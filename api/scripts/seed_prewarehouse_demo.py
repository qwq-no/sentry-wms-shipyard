#!/usr/bin/env python3
"""B230: rebuild one realistic DEMO-QD prewarehouse demonstration dataset.

Usage (inside the API container):
    python scripts/seed_prewarehouse_demo.py --dry-run
    python scripts/seed_prewarehouse_demo.py --confirm-demo [--manifest-out PATH]

Scope and safety
----------------
* Only the local development databases ``sentry`` and ``sentry_test`` are
  accepted; production-like environments are refused.
* Only the dedicated demonstration warehouse ``DEMO-QD`` (warehouse_id=3) is
  cleaned and rebuilt.  A ``--confirm-demo`` run replaces that warehouse's
  demonstration rows inside ONE database transaction: it deletes only rows
  whose ``warehouse_id = 3`` from the ``shipyard_prewarehouse_*`` tables,
  renames the warehouse to 启东前置仓, and then seeds the same dataset through
  existing public HTTP APIs.  Running it twice replaces the data instead of
  stacking duplicates.
* The three append-only history tables (stock moves, withdrawals, withdrawal
  items) reject DELETE by trigger.  Their row-level triggers are disabled only
  inside this single cleanup transaction, the warehouse-3 rows are deleted,
  and the triggers are re-enabled immediately; any failure rolls the whole
  transaction back, including the trigger state.
* Other warehouses, users/roles, legacy ticket tables, audit_log and all
  non-prewarehouse tables are preserved (verified before commit).  The old
  F223/F228 synthetic manufacturer row containing the obsolete batch marker
  is the only non-warehouse-scoped row removed, because it is visible demo
  junk in the global manufacturer master.
* All workbook content is synthetic and generated in memory.  No customer
  original file or real PII is read, copied or stored; phone numbers use the
  1390000xxxx demo range and companies/contacts are invented.
* Outbound orders: PICKUP orders are produced by uploading outbound-imports
  XLSX files and confirming them.  DAILY_DELIVERY orders must carry approved
  ``daily_need_ids``; under D-85 the current API only accepts that when an
  order is created through ``POST /prewarehouse/outbound-orders`` (import
  confirmation always produces PICKUP).  Those five daily-delivery demo
  orders therefore use that existing create-order API with lines and
  ``daily_need_ids``; all order confirmation, logistics, move and withdrawal
  history is written by the public APIs.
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

DEMO_WAREHOUSE_ID = 3
DEMO_WAREHOUSE_CODE = "DEMO-QD"
DEMO_WAREHOUSE_NAME = "启东前置仓"
DEMO_WAREHOUSE_ADDRESS = "江苏省南通市启东市吕四港镇海工大道18号"
ALLOWED_DATABASES = {"sentry", "sentry_test"}
DEMO_ACCOUNTS = (
    ("demo_shipyard_admin", "ADMIN"),
    ("demo_shipyard_manager", "SHIPYARD_MANAGER"),
    ("demo_shipyard_receiver", "RECEIVER"),
    ("demo_shipyard_outbound", "OUTBOUND"),
    ("demo_shipyard_viewer", "VIEWER"),
)
OLD_DEMO_MANUFACTURER_MARKER = "%FC-1798524158492-1-G3NJA%"
BASE = "/api/shipyard/prewarehouse"
DAILY_URL = f"{BASE}/daily-needs"
ORDER_URL = f"{BASE}/outbound-orders"
IMPORT_URL = f"{BASE}/imports"
OUTBOUND_IMPORT_URL = f"{BASE}/outbound-imports"
DRAWING_URL = f"{BASE}/drawing-counting"
STOCK_URL = f"{BASE}/in-stock-objects"

# Invented companies (no customer master data is read for this script).
MFR_PIPE = "南通海通管件有限公司"
MFR_FITTING = "江苏远洋舾装设备有限公司"
MFR_GRATING = "南京恒泰船舶配套有限公司"
MFR_HARDWARE = "苏州江南起重配件厂"
MANUFACTURERS = (
    {
        "name": MFR_PIPE,
        "contact_name": "张卫东",
        "phone": "0513-83880001",
        "address": "启东市海工园区兴海路8号",
        "is_active": True,
    },
    {
        "name": MFR_FITTING,
        "contact_name": "王建华",
        "phone": "0513-83880002",
        "address": "启东市吕四港镇朝阳路18号",
        "is_active": True,
    },
    {
        "name": MFR_GRATING,
        "contact_name": "刘志强",
        "phone": "025-58001123",
        "address": "南京市江宁区秣陵街道长青街9号",
        "is_active": True,
    },
    {
        "name": MFR_HARDWARE,
        "contact_name": "赵敏",
        "phone": "0512-66182233",
        "address": "苏州市相城区望亭镇迎湖路6号",
        "is_active": False,
    },
)
DELIVERY_RESOURCES = (
    ("5T叉车", "厂内管件与铁舾件配送，5吨叉车"),
    ("2T牵引车", "托盘转运，2吨牵引车"),
    ("3T叉车", "备件与舾装件配送，3吨叉车"),
)
DELIVERY_WORKERS = (
    ("陈海峰", "厂内配送员，负责管电托盘"),
    ("李卫东", "厂内配送员，负责铁舾托盘"),
    ("周建平", "厂内配送员，负责零星配送"),
)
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
NEED_XLSX_HEADERS = [
    "工程号",
    "分段号",
    "托盘号",
    "托盘名称",
    "工单状态",
    None,
    "申请人",
    "部门",
    "配送地址",
    "联系人",
    "手机号",
    "需求时间",
    "配送资源1",
    "配送员1",
    "配送资源2",
    "配送员2",
    "确认人",
    "完成时间",
    "确认状态",
]
OUTBOUND_XLSX_HEADERS = [
    "序号",
    "工程号",
    "托盘号",
    "物资描述",
    "数量",
    "单位",
    "保管员",
    "备注",
]


class DemoSeedError(RuntimeError):
    """A safe user-facing refusal or verification failure."""


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise DemoSeedError(message)


# --------------------------------------------------------------------------
# Dataset definitions
# --------------------------------------------------------------------------


def _delivery_row(
    *,
    note: str,
    ship: str,
    pallet: str,
    spec: str,
    drawing: str,
    item: str,
    qty: str,
    po_line: str,
    supplier: str,
    receipt_date: date,
    location: str,
    unit: str = "件",
    weight: str = "1.00",
    change: str = "",
    remark: str = "",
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
        "PO号": f"PO-{ship}-2026-12",
        "PO行号": po_line,
        "改单号": change,
        "供应商": supplier,
        "收货日期": receipt_date,
        "存放位置": location,
        "备注": remark,
    }


def _delivery_imports() -> list[dict]:
    """Three realistic delivery-detail workbooks (synthetic, plausible values)."""

    note_a = "SH-20261222-01"
    note_b = "SH-20261223-02"
    note_c = "SH-20261224-03"
    a_date = date(2026, 12, 22)
    b_date = date(2026, 12, 23)
    c_date = date(2026, 12, 24)
    return [
        {
            "file_name": "H1405船交货明细-20261222.xlsx",
            "delivery_note_no": note_a,
            "rows": [
                _delivery_row(
                    note=note_a, ship="H1405", pallet="D20FP140142",
                    spec="管支架", drawing="D20-140142-1", item="管支架",
                    qty="6", po_line="010", supplier=MFR_PIPE,
                    receipt_date=a_date, location="D20-A01", weight="18.50",
                    remark="木箱包装",
                ),
                _delivery_row(
                    note=note_a, ship="H1405", pallet="D20FP140142",
                    spec="管托座", drawing="D20-140142-2", item="管托座",
                    qty="4", po_line="020", supplier=MFR_PIPE,
                    receipt_date=a_date, location="D20-A02", weight="9.80",
                    remark="木箱包装",
                ),
                _delivery_row(
                    note=note_a, ship="H1405", pallet="D20FP140143",
                    spec="铁舾件", drawing="D20-140143-1", item="铁舾件",
                    qty="8", po_line="030", supplier=MFR_FITTING,
                    receipt_date=a_date, location="D20-A03", weight="26.00",
                    remark="",
                ),
                _delivery_row(
                    note=note_a, ship="H1405", pallet="D20FP140144",
                    spec="管支架", drawing="D20-140144-1", item="管支架",
                    qty="5", po_line="040", supplier=MFR_PIPE,
                    receipt_date=a_date, location="D20-A04", weight="15.20",
                    change="ECN-H1405-01", remark="按改单数量送货",
                ),
                _delivery_row(
                    note=note_a, ship="H1405", pallet="D20FP140145",
                    spec="梯子扶手", drawing="D20-140145-1", item="梯子扶手",
                    qty="4", po_line="050", supplier=MFR_FITTING,
                    receipt_date=a_date, location="D20-B01", unit="套",
                    weight="12.40", remark="",
                ),
                _delivery_row(
                    note=note_a, ship="H1405", pallet="D20FP140146",
                    spec="管支架", drawing="D20-140146-1", item="管支架",
                    qty="4", po_line="060", supplier=MFR_PIPE,
                    receipt_date=a_date, location="D20-A06", weight="11.60",
                    remark="",
                ),
            ],
        },
        {
            "file_name": "H1615船交货明细-20261223.xlsx",
            "delivery_note_no": note_b,
            "rows": [
                _delivery_row(
                    note=note_b, ship="H1615", pallet="124FE110121",
                    spec="铁舾件", drawing="124-110121-1", item="铁舾件",
                    qty="8", po_line="010", supplier=MFR_FITTING,
                    receipt_date=b_date, location="124-A01", weight="24.00",
                    remark="",
                ),
                _delivery_row(
                    note=note_b, ship="H1615", pallet="124FE110121",
                    spec="栏杆立柱", drawing="124-110121-2", item="栏杆立柱",
                    qty="6", po_line="020", supplier=MFR_FITTING,
                    receipt_date=b_date, location="124-A02", weight="8.40",
                    remark="",
                ),
                _delivery_row(
                    note=note_b, ship="H1615", pallet="124FE110122",
                    spec="管支架", drawing="124-110122-1", item="管支架",
                    qty="6", po_line="030", supplier=MFR_PIPE,
                    receipt_date=b_date, location="124-A03", weight="16.80",
                    change="ECN-H1615-02", remark="现场安装顺序调整",
                ),
                _delivery_row(
                    note=note_b, ship="H1615", pallet="124FE110123",
                    spec="格栅板", drawing="124-110123-1", item="格栅板",
                    qty="5", po_line="040", supplier=MFR_GRATING,
                    receipt_date=b_date, location="124-B01", unit="张",
                    weight="21.00", remark="",
                ),
                _delivery_row(
                    note=note_b, ship="H1615", pallet="125FE110131",
                    spec="铁舾件", drawing="125-110131-1", item="铁舾件",
                    qty="4", po_line="050", supplier=MFR_FITTING,
                    receipt_date=b_date, location="125-A01", weight="13.20",
                    remark="",
                ),
                _delivery_row(
                    note=note_b, ship="H1615", pallet="126FE110141",
                    spec="铁舾件", drawing="126-110141-1", item="铁舾件",
                    qty="5", po_line="060", supplier=MFR_FITTING,
                    receipt_date=b_date, location="126-A01", weight="14.50",
                    remark="",
                ),
            ],
        },
        {
            "file_name": "H2615船交货明细-20261224.xlsx",
            "delivery_note_no": note_c,
            "rows": [
                _delivery_row(
                    note=note_c, ship="H2615", pallet="E18FP261501",
                    spec="管支架", drawing="E18-261501-1", item="管支架",
                    qty="7", po_line="010", supplier=MFR_PIPE,
                    receipt_date=c_date, location="E18-A01", weight="19.60",
                    remark="",
                ),
                _delivery_row(
                    note=note_c, ship="H2615", pallet="E18FP261502",
                    spec="铁舾件", drawing="E18-261502-1", item="铁舾件",
                    qty="6", po_line="020", supplier=MFR_FITTING,
                    receipt_date=c_date, location="E18-A02", weight="18.00",
                    remark="",
                ),
                _delivery_row(
                    note=note_c, ship="H2615", pallet="E18FE261503",
                    spec="梯子扶手", drawing="E18-261503-1", item="梯子扶手",
                    qty="5", po_line="030", supplier=MFR_FITTING,
                    receipt_date=c_date, location="E18-B01", unit="套",
                    weight="15.00", remark="",
                ),
                _delivery_row(
                    note=note_c, ship="H2615", pallet="E19FE261504",
                    spec="格栅板", drawing="E19-261504-1", item="格栅板",
                    qty="4", po_line="040", supplier=MFR_GRATING,
                    receipt_date=c_date, location="E19-B01", unit="张",
                    weight="16.80", remark="厂家在途，尚未到货",
                ),
                _delivery_row(
                    note=note_c, ship="H2615", pallet="E19FE261505",
                    spec="格栅板", drawing="E19-261505-1", item="格栅板",
                    qty="4", po_line="050", supplier=MFR_GRATING,
                    receipt_date=c_date, location="E19-B02", unit="张",
                    weight="17.20", remark="",
                ),
                _delivery_row(
                    note=note_c, ship="H2615", pallet="/",
                    spec="法兰", drawing="E19-261506-1", item="法兰",
                    qty="3", po_line="060", supplier=MFR_GRATING,
                    receipt_date=c_date, location="E19-C01", weight="6.50",
                    remark="散件入货池",
                ),
                _delivery_row(
                    note=note_c, ship="H2615", pallet="/",
                    spec="法兰", drawing="E19-261506-1", item="法兰",
                    qty="2", po_line="070", supplier=MFR_GRATING,
                    receipt_date=c_date, location="E19-C01", weight="4.30",
                    remark="散件入货池",
                ),
            ],
        },
    ]


def _count_plan() -> dict[str, list[dict]]:
    """Actual counting registrations.

    E19FE261504 is intentionally not registered (NOT_ARRIVED);
    D20FP140143 is short by 2 (listed 8, received 6);
    124FE110123 is over by 1 (listed 5, received 6).
    """

    note_a = "SH-20261222-01"
    note_b = "SH-20261223-02"
    note_c = "SH-20261224-03"

    def pallet(ship: str, pallet_no: str, *allocations: tuple[str, str, str]) -> dict:
        return {
            "entry_mode": "PALLET",
            "ship_no": ship,
            "pallet_no": pallet_no,
            "reported_quantity": str(
                sum(Decimal(quantity) for _spec, quantity, _loc in allocations)
            ),
            "allocations": [
                {
                    "target_kind": "PALLET",
                    "pallet_no": pallet_no,
                    "material_spec": spec,
                    "actual_quantity": quantity,
                    "actual_storage_location": location,
                }
                for spec, quantity, location in allocations
            ],
        }

    return {
        note_a: [
            pallet("H1405", "D20FP140142", ("管支架", "6", "D20-A01"), ("管托座", "4", "D20-A02")),
            pallet("H1405", "D20FP140143", ("铁舾件", "6", "D20-A03")),
            pallet("H1405", "D20FP140144", ("管支架", "5", "D20-A04")),
            pallet("H1405", "D20FP140145", ("梯子扶手", "4", "D20-B01")),
            pallet("H1405", "D20FP140146", ("管支架", "4", "D20-A06")),
        ],
        note_b: [
            pallet("H1615", "124FE110121", ("铁舾件", "8", "124-A01"), ("栏杆立柱", "6", "124-A02")),
            pallet("H1615", "124FE110122", ("管支架", "6", "124-A03")),
            pallet("H1615", "124FE110123", ("格栅板", "6", "124-B01")),
            pallet("H1615", "125FE110131", ("铁舾件", "4", "125-A01")),
            pallet("H1615", "126FE110141", ("铁舾件", "5", "126-A01")),
        ],
        note_c: [
            pallet("H2615", "E18FP261501", ("管支架", "7", "E18-A01")),
            pallet("H2615", "E18FP261502", ("铁舾件", "6", "E18-A02")),
            pallet("H2615", "E18FE261503", ("梯子扶手", "5", "E18-B01")),
            pallet("H2615", "E19FE261505", ("格栅板", "4", "E19-B02")),
            {
                "entry_mode": "DRAWING",
                "ship_no": "H2615",
                "drawing_no": "E19-261506-1",
                "reported_quantity": "5",
                "allocations": [
                    {
                        "target_kind": "DRAWING",
                        "material_spec": "法兰",
                        "actual_quantity": "5",
                        "actual_storage_location": "E19-C01",
                    }
                ],
            },
        ],
    }


def _need_row(
    *,
    sheet: str,
    ship: str,
    section: str,
    pallet: str,
    pallet_name: str,
    work_order: str,
    arrival: str,
    applicant: str,
    department: str,
    address: str,
    contact: str | None,
    phone: str | None,
    window: str | None,
    resource: str | None = None,
    worker: str | None = None,
    resource2: str | None = None,
    worker2: str | None = None,
) -> dict:
    return {
        "__sheet__": sheet,
        "工程号": ship,
        "分段号": section,
        "托盘号": pallet,
        "托盘名称": pallet_name,
        "工单状态": work_order,
        "__arrival__": arrival,
        "申请人": applicant,
        "部门": department,
        "配送地址": address,
        "联系人": contact,
        "手机号": phone,
        "需求时间": window,
        "配送资源1": resource,
        "配送员1": worker,
        "配送资源2": resource2,
        "配送员2": worker2,
        "确认人": None,
        "完成时间": None,
        "确认状态": None,
    }


def _daily_rows() -> list[dict]:
    """13 realistic daily needs on the visible 管电 / 铁舾 sheets."""

    rows = [
        _need_row(
            sheet="管电", ship="H1405", section="D20", pallet="D20FP140142",
            pallet_name="D20区域管电托盘表(C)", work_order="已完工",
            arrival="前置仓", applicant="顾晓东", department="船装部管电车间",
            address="H1405船 D20分段 船坞东侧", contact=None, phone=None,
            window=None, resource="2T牵引车", worker="李卫东",
        ),
        _need_row(
            sheet="管电", ship="H1405", section="D20", pallet="D20FP140144",
            pallet_name="D20区域管电托盘表(C)", work_order="已完工",
            arrival="前置仓", applicant="袁继忠", department="船装部管电车间",
            address="H1405船 D20分段 船坞东侧", contact="袁继忠",
            phone="13900000002", window="12月30日 上午",
        ),
        _need_row(
            sheet="管电", ship="H1405", section="D20", pallet="D20FP140146",
            pallet_name="D20区域管电托盘表(C)", work_order="已完工",
            arrival="前置仓", applicant="顾晓东", department="船装部管电车间",
            address="H1405船 D20分段 船坞东侧", contact="顾晓东",
            phone="13900000003", window="12月29日 下午",
            resource="5T叉车", worker="陈海峰",
        ),
        _need_row(
            sheet="管电", ship="H1615", section="124", pallet="124FE110121",
            pallet_name="124区域管电托盘表(A)", work_order="已完工",
            arrival="前置仓", applicant="吴春燕", department="船装部管电车间",
            address="H1615船 124分段 1号平台", contact="吴春燕",
            phone="13900000004", window="12月29日 上午 08:00-10:00",
            resource="5T叉车", worker="陈海峰",
            resource2="2T牵引车", worker2="李卫东",
        ),
        _need_row(
            sheet="管电", ship="H1615", section="124", pallet="124FE110122",
            pallet_name="124区域管电托盘表(A)", work_order="已完工",
            arrival="前置仓", applicant="沈建新", department="船装部管电车间",
            address="H1615船 124分段 1号平台", contact="沈建新",
            phone="13900000005", window="12月29日 上午",
            resource="2T牵引车", worker="李卫东",
        ),
        _need_row(
            sheet="管电", ship="H2615", section="E18", pallet="E18FP261501",
            pallet_name="E18区域管电托盘表(B)", work_order="已完工",
            arrival="前置仓", applicant="朱海涛", department="船装部管电车间",
            address="H2615船 E18分段 2号平台", contact="朱海涛",
            phone="13900000006", window="12月29日 下午",
            resource="5T叉车", worker="陈海峰",
        ),
        _need_row(
            sheet="铁舾", ship="H1405", section="D20", pallet="D20FP140143",
            pallet_name="D20区域铁舾托盘表(C)", work_order="已完工",
            arrival="前置仓", applicant="陈志明", department="船装部铁舾车间",
            address="H1405船 D20分段 船坞东侧", contact=None, phone=None,
            window="12月29日 上午", resource="3T叉车", worker="周建平",
        ),
        _need_row(
            sheet="铁舾", ship="H1405", section="D20", pallet="D20FP140145",
            pallet_name="D20区域铁舾托盘表(C)", work_order="已完工",
            arrival="前置仓", applicant="宋佳明", department="船装部铁舾车间",
            address="H1405船 D20分段 船坞东侧", contact="宋佳明",
            phone="13900000008", window="12月29日 上午",
            resource="5T叉车", worker="陈海峰",
        ),
        _need_row(
            sheet="铁舾", ship="H1615", section="124", pallet="124FE110123",
            pallet_name="124区域铁舾托盘表(A)", work_order="已完工",
            arrival="前置仓", applicant="陆晓峰", department="船装部铁舾车间",
            address="H1615船 124分段 1号平台", contact="陆晓峰",
            phone="13900000009", window="12月28日 下午",
            resource="2T牵引车", worker="李卫东",
        ),
        _need_row(
            sheet="铁舾", ship="H1615", section="125", pallet="125FE110131",
            pallet_name="125区域铁舾托盘表(A)", work_order="已完工",
            arrival="前置仓", applicant="张伟民", department="船装部铁舾车间",
            address="H1615船 125分段 1号平台", contact="张伟民",
            phone="13900000010", window="12月30日 下午",
            resource="3T叉车", worker="周建平",
        ),
        _need_row(
            sheet="铁舾", ship="H2615", section="E18", pallet="E18FP261502",
            pallet_name="E18区域铁舾托盘表(B)", work_order="已完工",
            arrival="前置仓", applicant="朱海涛", department="船装部铁舾车间",
            address="H2615船 E18分段 2号平台", contact="朱海涛",
            phone="13900000011", window="12月29日 上午",
            resource="5T叉车", worker="陈海峰",
        ),
        _need_row(
            sheet="铁舾", ship="H2615", section="E18", pallet="E18FE261503",
            pallet_name="E18区域铁舾托盘表(B)", work_order="已完工",
            arrival="前置仓", applicant="顾晓东", department="船装部铁舾车间",
            address="H2615船 E18分段 2号平台", contact="顾晓东",
            phone="13900000012", window="12月29日 上午",
            resource="3T叉车", worker="周建平",
        ),
        _need_row(
            sheet="铁舾", ship="H2615", section="E19", pallet="E19FE261504",
            pallet_name="E19区域铁舾托盘表(B)", work_order="制作中",
            arrival="未到 南京恒泰", applicant="吴春燕",
            department="船装部铁舾车间", address="H2615船 E19分段 2号平台",
            contact="吴春燕", phone="13900000013", window="12月31日 上午",
            resource="2T牵引车", worker="李卫东",
        ),
    ]
    return rows


def _hidden_daily_rows() -> list[dict]:
    """Hidden legacy Sheet1 rows; default import must ignore them."""

    return [
        _need_row(
            sheet="Sheet1", ship="H1405", section="D20", pallet="D20FP140199",
            pallet_name="D20区域管电托盘表(C)", work_order="已完工",
            arrival="前置仓", applicant="顾晓东", department="船装部管电车间",
            address="H1405船 D20分段 船坞东侧", contact="顾晓东",
            phone="13900000003", window="12月29日 下午",
            resource="5T叉车", worker="陈海峰",
        ),
        _need_row(
            sheet="Sheet1", ship="H1615", section="124", pallet="124FE110199",
            pallet_name="124区域管电托盘表(A)", work_order="已完工",
            arrival="前置仓", applicant="吴春燕", department="船装部管电车间",
            address="H1615船 124分段 1号平台", contact="吴春燕",
            phone="13900000004", window="12月29日 上午",
            resource="5T叉车", worker="陈海峰",
        ),
    ]


def _need_key(ship: str, pallet: str) -> str:
    return f"{ship}|{pallet}"


NEED_PENDING_KEYS = (
    _need_key("H1615", "124FE110122"),
    _need_key("H1615", "125FE110131"),
)
NEED_REJECT_REASONS = {
    _need_key("H2615", "E18FP261501"): "需求时间与当前配送班次冲突，请调整为12月30日上午后重新提交",
    _need_key("H1405", "D20FP140143"): "联系人及联系电话为空，请补齐后重新提交",
}
NEED_APPROVED_KEYS = (
    _need_key("H1405", "D20FP140146"),
    _need_key("H1615", "124FE110121"),
    _need_key("H1405", "D20FP140145"),
    _need_key("H1615", "124FE110123"),
    _need_key("H2615", "E18FP261502"),
    _need_key("H2615", "E18FE261503"),
)
EXPECTED_NEED_STATUS = {
    _need_key("H1405", "D20FP140142"): "DRAFT",
    _need_key("H1405", "D20FP140144"): "DRAFT",
    _need_key("H2615", "E19FE261504"): "DRAFT",
    _need_key("H1615", "124FE110122"): "PENDING",
    _need_key("H1615", "125FE110131"): "PENDING",
    _need_key("H2615", "E18FP261501"): "REJECTED",
    _need_key("H1405", "D20FP140143"): "REJECTED",
    _need_key("H1405", "D20FP140146"): "APPROVED",
    _need_key("H1615", "124FE110121"): "APPROVED",
    _need_key("H1405", "D20FP140145"): "APPROVED",
    _need_key("H1615", "124FE110123"): "APPROVED",
    _need_key("H2615", "E18FP261502"): "APPROVED",
    _need_key("H2615", "E18FE261503"): "APPROVED",
}

DAILY_ORDERS = (
    {
        "key": "daily_signed",
        "need_key": _need_key("H1405", "D20FP140145"),
        "source": "QD-CK-20261229-01",
        "lines": (("H1405", "D20FP140145", "梯子扶手", "4"),),
        "mode": "PALLET",
        "stages": ("loading", "shipment", "handover", "signoff"),
        "withdraw": False,
    },
    {
        "key": "daily_loaded",
        "need_key": _need_key("H1615", "124FE110121"),
        "source": "QD-CK-20261229-02",
        # The pallet exists in stock, so the API forces whole-pallet (PALLET)
        # confirmation and allocates both remaining specs (8 + 6 = 14).
        "lines": (("H1615", "124FE110121", "铁舾件", "14"),),
        "mode": "PALLET",
        "stages": ("loading",),
        "withdraw": False,
    },
    {
        "key": "daily_shipped",
        "need_key": _need_key("H2615", "E18FP261502"),
        "source": "QD-CK-20261229-03",
        "lines": (("H2615", "E18FP261502", "铁舾件", "6"),),
        "mode": "PALLET",
        "stages": ("loading", "shipment"),
        "withdraw": False,
    },
    {
        "key": "daily_handed",
        "need_key": _need_key("H2615", "E18FE261503"),
        "source": "QD-CK-20261229-04",
        "lines": (("H2615", "E18FE261503", "梯子扶手", "5"),),
        "mode": "PALLET",
        "stages": ("loading", "shipment", "handover"),
        "withdraw": False,
    },
    {
        "key": "daily_withdrawn",
        "need_key": _need_key("H1615", "124FE110123"),
        "source": "QD-CK-20261229-05",
        "lines": (("H1615", "124FE110123", "格栅板", "6"),),
        "mode": "PALLET",
        "stages": ("loading",),
        "withdraw": True,
    },
)

EXPECTED_ORDER_STATE = {
    "daily_signed": {
        "origin": "DAILY_DELIVERY", "status": "COMPLETED",
        "logistics": "SIGNED", "source": "QD-CK-20261229-01",
        "need_key": _need_key("H1405", "D20FP140145"), "withdrawn": False,
    },
    "daily_loaded": {
        "origin": "DAILY_DELIVERY", "status": "COMPLETED",
        "logistics": "LOADED", "source": "QD-CK-20261229-02",
        "need_key": _need_key("H1615", "124FE110121"), "withdrawn": False,
    },
    "daily_shipped": {
        "origin": "DAILY_DELIVERY", "status": "COMPLETED",
        "logistics": "SHIPPED", "source": "QD-CK-20261229-03",
        "need_key": _need_key("H2615", "E18FP261502"), "withdrawn": False,
    },
    "daily_handed": {
        "origin": "DAILY_DELIVERY", "status": "COMPLETED",
        "logistics": "HANDED_OVER", "source": "QD-CK-20261229-04",
        "need_key": _need_key("H2615", "E18FE261503"), "withdrawn": False,
    },
    "daily_withdrawn": {
        "origin": "DAILY_DELIVERY", "status": "COMPLETED",
        "logistics": "LOADED", "source": "QD-CK-20261229-05",
        "need_key": _need_key("H1615", "124FE110123"), "withdrawn": True,
    },
    "pickup_signed": {
        "origin": "PICKUP", "status": "COMPLETED",
        "logistics": "SIGNED", "source": "QD-TH-20261226-01",
        "need_key": None, "withdrawn": False,
    },
    "pickup_loaded": {
        "origin": "PICKUP", "status": "COMPLETED",
        "logistics": "NOT_LOADED", "source": "QD-TH-20261227-02",
        "need_key": None, "withdrawn": False,
    },
    "pickup_shipped": {
        "origin": "PICKUP", "status": "COMPLETED",
        "logistics": "SHIPPED", "source": "QD-TH-20261227-04",
        "need_key": None, "withdrawn": False,
    },
}


def _outbound_imports() -> list[dict]:
    """Outbound-demand workbooks; the last one stays PARSED (to be confirmed)."""

    def line(seq, ship, pallet, spec, qty, unit="件", remark=""):
        return {
            "序号": seq,
            "工程号": ship,
            "托盘号": pallet,
            "物资描述": spec,
            "数量": qty,
            "单位": unit,
            "保管员": "袁继忠",
            "备注": remark,
        }

    return [
        {
            "file_name": "出库需求-20261226-01.xlsx",
            "source_document_no": "QD-TH-20261226-01",
            "source_date": date(2026, 12, 26),
            "mode": "PALLET",
            "lines": [
                line(1, "H1405", "D20FP140142", "管支架", 10, remark="提货单整托出库"),
                line(2, "H1405", "D20FP140144", "管支架", 5, remark="提货单整托出库"),
                line(3, "H2615", "E18FP261501", "管支架", 7, remark="提货单整托出库"),
            ],
        },
        {
            "file_name": "出库需求-20261227-02.xlsx",
            "source_document_no": "QD-TH-20261227-02",
            "source_date": date(2026, 12, 27),
            "mode": "PALLET",
            "lines": [
                line(1, "H1615", "126FE110141", "铁舾件", 5, remark="客户自提，待装车"),
                line(2, "H2615", "E19FE261505", "格栅板", 4, unit="张", remark="客户自提，待装车"),
            ],
        },
        {
            "file_name": "出库需求-20261227-04.xlsx",
            "source_document_no": "QD-TH-20261227-04",
            "source_date": date(2026, 12, 27),
            "mode": "SPEC",
            "allocations": (("125FE110131", "铁舾件", "2"),),
            "lines": [
                line(1, "H1615", "零星提货", "铁舾件", 2, remark="零星提货，不整托出库"),
            ],
        },
        {
            "file_name": "出库需求-20261228-03.xlsx",
            "source_document_no": "QD-TH-20261228-03",
            "source_date": date(2026, 12, 28),
            "mode": "PALLET",
            "preview_only": True,
            "lines": [
                line(1, "H1405", "D20FP140143", "铁舾件", 6, remark="待确认提货计划"),
                line(2, "H1615", "124FE110122", "管支架", 6, remark="待确认提货计划"),
            ],
        },
    ]


EXPECTED_OUTBOUND_NET = {
    ("PALLET", "D20FP140142", "管支架"): Decimal("6"),
    ("PALLET", "D20FP140142", "管托座"): Decimal("4"),
    ("PALLET", "D20FP140144", "管支架"): Decimal("5"),
    ("PALLET", "D20FP140145", "梯子扶手"): Decimal("4"),
    ("PALLET", "124FE110121", "铁舾件"): Decimal("8"),
    ("PALLET", "124FE110121", "栏杆立柱"): Decimal("6"),
    ("PALLET", "126FE110141", "铁舾件"): Decimal("5"),
    ("PALLET", "E18FP261501", "管支架"): Decimal("7"),
    ("PALLET", "E18FP261502", "铁舾件"): Decimal("6"),
    ("PALLET", "E18FE261503", "梯子扶手"): Decimal("5"),
    ("PALLET", "E19FE261505", "格栅板"): Decimal("4"),
    ("PALLET", "125FE110131", "铁舾件"): Decimal("2"),
}
EXPECTED_OUTBOUND_WITHDRAWN = {
    ("PALLET", "124FE110123", "格栅板"): Decimal("6"),
}


def _expected_arrival() -> dict[tuple[str, str, str], Decimal]:
    totals: dict[tuple[str, str, str], Decimal] = defaultdict(Decimal)
    for workbook in _delivery_imports():
        for row in workbook["rows"]:
            pallet = row["托盘号"]
            if pallet in ("/", "／"):
                kind, identity = "DRAWING", row["图号"]
            else:
                kind, identity = "PALLET", pallet
            totals[(kind, identity, row["托盘描述"])] += Decimal(str(row["到货数量"]))
    return dict(totals)


def _expected_received() -> dict[tuple[str, str, str], Decimal]:
    totals: dict[tuple[str, str, str], Decimal] = defaultdict(Decimal)
    for registrations in _count_plan().values():
        for registration in registrations:
            identity = (
                registration["pallet_no"]
                if registration["entry_mode"] == "PALLET"
                else registration["drawing_no"]
            )
            for allocation in registration["allocations"]:
                key = (
                    registration["entry_mode"],
                    identity,
                    allocation["material_spec"],
                )
                totals[key] += Decimal(str(allocation["actual_quantity"]))
    return dict(totals)


def _plan_summary() -> dict:
    arrival = _expected_arrival()
    received = _expected_received()
    return {
        "manufacturers": [
            {"name": item["name"], "is_active": item["is_active"]}
            for item in MANUFACTURERS
        ],
        "delivery_resources": [name for name, _remark in DELIVERY_RESOURCES],
        "delivery_workers": [name for name, _remark in DELIVERY_WORKERS],
        "delivery_imports": [
            {
                "file_name": workbook["file_name"],
                "delivery_note_no": workbook["delivery_note_no"],
                "row_count": len(workbook["rows"]),
            }
            for workbook in _delivery_imports()
        ],
        "arrival_expected_total": str(sum(arrival.values())),
        "arrival_actual_total": str(sum(received.values())),
        "inbound_exceptions": {"SHORT": 1, "OVER": 1, "NOT_ARRIVED": 1},
        "daily_import": {
            "file_name": "船厂日需表-20261229.xlsx",
            "visible_sheets": ["管电", "铁舾"],
            "hidden_sheet_ignored": "Sheet1",
            "needs": 13,
            "statuses": {"DRAFT": 3, "PENDING": 2, "APPROVED": 6, "REJECTED": 2},
        },
        "outbound_orders": {
            "total": 8,
            "origins": {"DAILY_DELIVERY": 5, "PICKUP": 3},
            "states": {
                "SIGNED": 2,
                "COMPLETED_NOT_LOADED": 1,
                "COMPLETED_LOADED": 1,
                "COMPLETED_SHIPPED": 2,
                "COMPLETED_HANDED_OVER": 1,
                "withdrawn": 1,
            },
        },
        "outbound_imports": {"total": 4, "CONFIRMED": 3, "PARSED": 1},
        "stock_moves": 1,
        "stock": {
            "actual_total": str(sum(received.values())),
            "outbound_net_total": str(sum(EXPECTED_OUTBOUND_NET.values())),
            "withdrawn_total": str(sum(EXPECTED_OUTBOUND_WITHDRAWN.values())),
            "remaining_total": str(
                sum(received.values()) - sum(EXPECTED_OUTBOUND_NET.values())
            ),
        },
    }


# --------------------------------------------------------------------------
# HTTP and formatting helpers
# --------------------------------------------------------------------------


class DemoHTTPError(DemoSeedError):
    pass


def _expect(response, expected_status: int, label: str):
    if response.status_code != expected_status:
        body = response.get_json(silent=True)
        raise DemoHTTPError(
            f"{label}: HTTP {response.status_code} expected {expected_status} "
            f"body={json.dumps(body, ensure_ascii=False, sort_keys=True)[:1500]}"
        )
    return response


def _json(response, expected_status: int, label: str):
    _expect(response, expected_status, label)
    body = response.get_json(silent=True)
    if body is None:
        raise DemoHTTPError(f"{label}: expected JSON body")
    return body


def _get_json(client, headers, url: str, *, query=None, expected=200, label=None):
    response = client.get(url, query_string=query or {}, headers=headers)
    return _json(response, expected, label or f"GET {url}")


def _post_json(client, headers, url: str, payload, *, expected=200, label=None):
    response = client.post(url, json=payload, headers=headers)
    return _json(response, expected, label or f"POST {url}")


def _put_json(client, headers, url: str, payload, *, expected=200, label=None):
    response = client.put(url, json=payload, headers=headers)
    return _json(response, expected, label or f"PUT {url}")


def _patch_json(client, headers, url: str, payload, *, expected=200, label=None):
    response = client.patch(url, json=payload, headers=headers)
    return _json(response, expected, label or f"PATCH {url}")


def _login(client, username: str, password: str) -> dict[str, str]:
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    body = _json(response, 200, f"login {username}")
    return {"Authorization": f"Bearer {body['token']}"}


def _delivery_xlsx_bytes(rows: list[dict]) -> bytes:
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


def _need_xlsx_bytes() -> bytes:
    workbook = Workbook()
    workbook.remove(workbook.active)
    rows = _daily_rows()
    sheets = (
        ("管电", [row for row in rows if row["__sheet__"] == "管电"], None),
        ("铁舾", [row for row in rows if row["__sheet__"] == "铁舾"], None),
        ("Sheet1", _hidden_daily_rows(), "hidden"),
    )
    for title, sheet_rows, state in sheets:
        worksheet = workbook.create_sheet(title)
        if state is not None:
            worksheet.sheet_state = state
        worksheet.append(NEED_XLSX_HEADERS)
        for row in sheet_rows:
            worksheet.append(
                [
                    row.get("__arrival__") if header is None else row.get(header)
                    for header in NEED_XLSX_HEADERS
                ]
            )
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _outbound_xlsx_bytes(workbook: dict) -> bytes:
    book = Workbook()
    worksheet = book.active
    worksheet.title = "出库导入"
    worksheet.cell(1, 2, "发放日期")
    worksheet.cell(1, 4, "启东前置仓发货单")
    worksheet.cell(1, 8, "单号")
    worksheet.cell(2, 2, workbook["source_date"])
    worksheet.cell(2, 8, workbook["source_document_no"])
    for offset, label in enumerate(OUTBOUND_XLSX_HEADERS):
        worksheet.cell(3, 1 + offset, label)
    for row_offset, row in enumerate(workbook["lines"], start=4):
        for offset, label in enumerate(OUTBOUND_XLSX_HEADERS):
            worksheet.cell(row_offset, 1 + offset, row.get(label))
    stream = BytesIO()
    book.save(stream)
    book.close()
    return stream.getvalue()


# --------------------------------------------------------------------------
# Preflight / database safety snapshots
# --------------------------------------------------------------------------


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
            raise DemoSeedError(f"演示账号 {username} 角色或启用状态不符合预期")
        accounts[username] = {
            "user_id": int(row["user_id"]),
            "role": row["role"],
            "is_active": bool(row["is_active"]),
            "warehouse_ids": [int(value) for value in (row["warehouse_ids"] or [])],
        }
    return accounts


def _warehouse_table_names(session) -> list[str]:
    rows = session.execute(
        text(
            "SELECT table_name FROM information_schema.columns "
            "WHERE table_schema = 'public' AND column_name = 'warehouse_id' "
            "AND table_name LIKE 'shipyard_prewarehouse_%' ORDER BY table_name"
        )
    )
    return [row[0] for row in rows]


def _warehouse_table_counts(session, warehouse_id: int) -> dict[str, int]:
    return {
        table: int(
            session.execute(
                text(f'SELECT COUNT(*) FROM "{table}" WHERE warehouse_id = :wid'),
                {"wid": warehouse_id},
            ).scalar_one()
        )
        for table in _warehouse_table_names(session)
    }


def _snapshot_other_warehouses(session) -> dict:
    warehouses = session.execute(
        text(
            "SELECT warehouse_id, warehouse_code, warehouse_name, address, "
            "is_active, timezone FROM warehouses ORDER BY warehouse_id"
        )
    ).mappings().all()
    warehouse_rows = {
        int(row["warehouse_id"]): tuple(
            row[key]
            for key in ("warehouse_code", "warehouse_name", "address", "is_active", "timezone")
        )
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
        )
        for warehouse_id, count in rows:
            counts[(table, int(warehouse_id))] = int(count)
    return {"warehouses": warehouse_rows, "counts": counts}


def _check_other_warehouses_unchanged(session, before: dict) -> None:
    after = _snapshot_other_warehouses(session)
    for warehouse_id, row in before["warehouses"].items():
        if warehouse_id == DEMO_WAREHOUSE_ID:
            continue
        _require(
            after["warehouses"].get(warehouse_id) == row,
            f"既有仓库 {warehouse_id} 被改动",
        )
    before_ids = set(before["warehouses"]) - {DEMO_WAREHOUSE_ID}
    after_counts = {
        key: value for key, value in after["counts"].items() if key[1] in before_ids
    }
    expected_counts = {
        key: value for key, value in before["counts"].items() if key[1] in before_ids
    }
    _require(after_counts == expected_counts, "其他仓库的业务行数被改动")


def _prewarehouse_table_set(session) -> set[str]:
    return set(_all_prewarehouse_tables(session))


def _snapshot_other_table_counts(session) -> dict[str, int]:
    excluded = _prewarehouse_table_set(session) | {
        "audit_log",
        "audit_log_chain_head",
        "warehouses",
        "users",
        "user_page_permissions",
        "shipyard_manufacturers",
    }
    tables = [
        row[0]
        for row in session.execute(
            text(
                "SELECT table_name FROM information_schema.tables "
                "WHERE table_schema = 'public' AND table_type = 'BASE TABLE' "
                "ORDER BY table_name"
            )
        )
        if row[0] not in excluded
    ]
    return {
        table: int(session.execute(text(f'SELECT COUNT(*) FROM "{table}"')).scalar_one())
        for table in tables
    }


def _snapshot_other_manufacturers(session) -> list[tuple]:
    rows = session.execute(
        text(
            "SELECT name, contact_name, phone, address, is_active "
            "FROM shipyard_manufacturers ORDER BY name"
        )
    ).fetchall()
    target_names = {item["name"].lower() for item in MANUFACTURERS}
    return sorted(
        (
            row[0],
            row[1],
            row[2],
            row[3],
            bool(row[4]),
        )
        for row in rows
        if str(row[0]).lower() not in target_names
        and "FC-1798524158492-1-G3NJA" not in str(row[0])
    )


def _users_with_warehouse(session, warehouse_id: int) -> set[str]:
    rows = session.execute(
        text(
            "SELECT username FROM users WHERE :wid = ANY("
            "COALESCE(warehouse_ids, ARRAY[]::integer[])) ORDER BY username"
        ),
        {"wid": warehouse_id},
    )
    return {row[0] for row in rows}


def _preflight(session, db_name: str) -> dict:
    accounts = _query_accounts(session)
    by_code = session.execute(
        text(
            "SELECT warehouse_id, warehouse_code, warehouse_name, address, "
            "is_active FROM warehouses WHERE warehouse_code = :code"
        ),
        {"code": DEMO_WAREHOUSE_CODE},
    ).mappings().one_or_none()
    by_id = session.execute(
        text(
            "SELECT warehouse_id, warehouse_code, warehouse_name, address, "
            "is_active FROM warehouses WHERE warehouse_id = :wid"
        ),
        {"wid": DEMO_WAREHOUSE_ID},
    ).mappings().one_or_none()
    if by_code is not None and int(by_code["warehouse_id"]) != DEMO_WAREHOUSE_ID:
        raise DemoSeedError(
            f"仓库编码 {DEMO_WAREHOUSE_CODE} 已存在于 warehouse_id="
            f"{by_code['warehouse_id']}，拒绝操作"
        )
    if by_id is not None and by_id["warehouse_code"] != DEMO_WAREHOUSE_CODE:
        raise DemoSeedError(
            f"warehouse_id={DEMO_WAREHOUSE_ID} 不是 {DEMO_WAREHOUSE_CODE}"
            f"（实际编码 {by_id['warehouse_code']}），拒绝操作"
        )
    return {
        "database": db_name,
        "accounts": accounts,
        "existing_warehouse": dict(by_code) if by_code is not None else None,
        "other_warehouses": _snapshot_other_warehouses(session),
        "users_with_demo_before": _users_with_warehouse(session, DEMO_WAREHOUSE_ID),
        "other_table_counts": _snapshot_other_table_counts(session),
        "other_manufacturers": _snapshot_other_manufacturers(session),
        "demo_counts_before": _demo_table_counts(session, DEMO_WAREHOUSE_ID),
    }


# --------------------------------------------------------------------------
# Controlled demo-warehouse cleanup (warehouse_id=3 only)
# --------------------------------------------------------------------------


APPEND_ONLY_TRIGGERS = (
    (
        "shipyard_prewarehouse_stock_moves",
        "trg_shipyard_prewarehouse_stock_moves_append_only",
    ),
    (
        "shipyard_prewarehouse_outbound_withdrawals",
        "trg_shipyard_prewarehouse_outbound_withdrawals_append_only",
    ),
    (
        "shipyard_prewarehouse_outbound_withdrawal_items",
        "trg_shipyard_prewarehouse_outbound_withdrawal_items_append_only",
    ),
)

# Child tables without a warehouse_id column: rows belong to the demo
# warehouse through their FK parents.  The same scoped predicate is used by
# cleanup, row-count reporting and the legacy-marker scan.
CHILD_SCOPE_CONDITIONS = {
    "shipyard_prewarehouse_count_lines": (
        "record_id IN (SELECT r.record_id FROM shipyard_prewarehouse_count_records r "
        "JOIN shipyard_prewarehouse_count_sessions s ON s.session_id = r.session_id "
        "WHERE s.warehouse_id = :wid) "
        "OR pallet_item_id IN (SELECT i.item_id FROM shipyard_prewarehouse_items i "
        "JOIN shipyard_prewarehouse_pallet_groups g ON g.group_id = i.group_id "
        "WHERE g.warehouse_id = :wid) "
        "OR pool_line_id IN (SELECT pl.line_id FROM shipyard_prewarehouse_pool_lines pl "
        "JOIN shipyard_prewarehouse_pools p ON p.pool_id = pl.pool_id "
        "WHERE p.warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_count_records": (
        "session_id IN (SELECT session_id FROM shipyard_prewarehouse_count_sessions "
        "WHERE warehouse_id = :wid) "
        "OR pallet_group_id IN (SELECT group_id FROM shipyard_prewarehouse_pallet_groups "
        "WHERE warehouse_id = :wid) "
        "OR pool_id IN (SELECT pool_id FROM shipyard_prewarehouse_pools "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_daily_need_application_assignments": (
        "application_id IN (SELECT a.application_id "
        "FROM shipyard_prewarehouse_daily_need_applications a "
        "JOIN shipyard_prewarehouse_daily_needs n ON n.need_id = a.need_id "
        "WHERE n.warehouse_id = :wid) "
        "OR resource_id IN (SELECT resource_id FROM shipyard_prewarehouse_delivery_resources "
        "WHERE warehouse_id = :wid) "
        "OR worker_id IN (SELECT worker_id FROM shipyard_prewarehouse_delivery_workers "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_daily_need_applications": (
        "need_id IN (SELECT need_id FROM shipyard_prewarehouse_daily_needs "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_daily_need_assignments": (
        "need_id IN (SELECT need_id FROM shipyard_prewarehouse_daily_needs "
        "WHERE warehouse_id = :wid) "
        "OR resource_id IN (SELECT resource_id FROM shipyard_prewarehouse_delivery_resources "
        "WHERE warehouse_id = :wid) "
        "OR worker_id IN (SELECT worker_id FROM shipyard_prewarehouse_delivery_workers "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_daily_need_history": (
        "need_id IN (SELECT need_id FROM shipyard_prewarehouse_daily_needs "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_drawing_count_lines": (
        "record_id IN (SELECT r.record_id FROM shipyard_prewarehouse_drawing_count_records r "
        "JOIN shipyard_prewarehouse_drawing_count_sessions s ON s.session_id = r.session_id "
        "WHERE s.warehouse_id = :wid) "
        "OR import_id IN (SELECT import_id FROM shipyard_prewarehouse_imports "
        "WHERE warehouse_id = :wid) "
        "OR pallet_item_id IN (SELECT i.item_id FROM shipyard_prewarehouse_items i "
        "JOIN shipyard_prewarehouse_pallet_groups g ON g.group_id = i.group_id "
        "WHERE g.warehouse_id = :wid) "
        "OR pool_line_id IN (SELECT pl.line_id FROM shipyard_prewarehouse_pool_lines pl "
        "JOIN shipyard_prewarehouse_pools p ON p.pool_id = pl.pool_id "
        "WHERE p.warehouse_id = :wid) "
        "OR pallet_group_id IN (SELECT group_id FROM shipyard_prewarehouse_pallet_groups "
        "WHERE warehouse_id = :wid) "
        "OR pool_id IN (SELECT pool_id FROM shipyard_prewarehouse_pools "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_drawing_count_receipt_sources": (
        "receipt_id IN (SELECT rc.receipt_id FROM shipyard_prewarehouse_drawing_count_receipts rc "
        "JOIN shipyard_prewarehouse_drawing_count_sessions s ON s.session_id = rc.session_id "
        "WHERE s.warehouse_id = :wid) "
        "OR import_id IN (SELECT import_id FROM shipyard_prewarehouse_imports "
        "WHERE warehouse_id = :wid) "
        "OR pallet_item_id IN (SELECT i.item_id FROM shipyard_prewarehouse_items i "
        "JOIN shipyard_prewarehouse_pallet_groups g ON g.group_id = i.group_id "
        "WHERE g.warehouse_id = :wid) "
        "OR pool_line_id IN (SELECT pl.line_id FROM shipyard_prewarehouse_pool_lines pl "
        "JOIN shipyard_prewarehouse_pools p ON p.pool_id = pl.pool_id "
        "WHERE p.warehouse_id = :wid) "
        "OR pallet_group_id IN (SELECT group_id FROM shipyard_prewarehouse_pallet_groups "
        "WHERE warehouse_id = :wid) "
        "OR pool_id IN (SELECT pool_id FROM shipyard_prewarehouse_pools "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_drawing_count_receipts": (
        "session_id IN (SELECT session_id FROM shipyard_prewarehouse_drawing_count_sessions "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_drawing_count_records": (
        "session_id IN (SELECT session_id FROM shipyard_prewarehouse_drawing_count_sessions "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_items": (
        "group_id IN (SELECT group_id FROM shipyard_prewarehouse_pallet_groups "
        "WHERE warehouse_id = :wid) "
        "OR import_id IN (SELECT import_id FROM shipyard_prewarehouse_imports "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_outbound_import_rows": (
        "import_id IN (SELECT import_id FROM shipyard_prewarehouse_outbound_imports "
        "WHERE warehouse_id = :wid) "
        "OR created_order_line_id IN (SELECT l.line_id FROM shipyard_prewarehouse_outbound_order_lines l "
        "JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id = l.order_id "
        "WHERE o.warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_outbound_ocr_attempts": (
        "draft_id IN (SELECT draft_id FROM shipyard_prewarehouse_outbound_ocr_drafts "
        "WHERE warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_outbound_ocr_draft_rows": (
        "draft_id IN (SELECT draft_id FROM shipyard_prewarehouse_outbound_ocr_drafts "
        "WHERE warehouse_id = :wid) "
        "OR created_order_line_id IN (SELECT l.line_id FROM shipyard_prewarehouse_outbound_order_lines l "
        "JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id = l.order_id "
        "WHERE o.warehouse_id = :wid)"
    ),
    "shipyard_prewarehouse_pool_lines": (
        "pool_id IN (SELECT pool_id FROM shipyard_prewarehouse_pools "
        "WHERE warehouse_id = :wid) "
        "OR import_id IN (SELECT import_id FROM shipyard_prewarehouse_imports "
        "WHERE warehouse_id = :wid)"
    ),
}


def _all_prewarehouse_tables(session) -> list[str]:
    rows = session.execute(
        text(
            "SELECT table_name FROM information_schema.tables "
            "WHERE table_schema = 'public' AND table_type = 'BASE TABLE' "
            "AND table_name LIKE 'shipyard_prewarehouse_%' ORDER BY table_name"
        )
    )
    return [row[0] for row in rows]


def _table_scope_condition(table: str, warehouse_tables: set[str]) -> str:
    if table in warehouse_tables:
        return "warehouse_id = :wid"
    condition = CHILD_SCOPE_CONDITIONS.get(table)
    if condition is None:
        raise DemoSeedError(f"未定义演示仓清理范围的表: {table}")
    return condition


def _demo_table_counts(session, warehouse_id: int) -> dict[str, int]:
    warehouse_tables = set(_warehouse_table_names(session))
    counts = {}
    for table in _all_prewarehouse_tables(session):
        condition = _table_scope_condition(table, warehouse_tables)
        counts[table] = int(
            session.execute(
                text(f'SELECT COUNT(*) FROM "{table}" WHERE {condition}'),
                {"wid": warehouse_id},
            ).scalar_one()
        )
    return counts


def _clean_demo_warehouse(session) -> dict[str, int]:
    """Delete only the DEMO-QD rows from shipyard_prewarehouse_* tables.

    Tables with warehouse_id=3 are deleted directly; child tables without that
    column are scoped through their FK parents to the same warehouse.
    FK order is discovered by retrying each table inside a savepoint until all
    rows are gone, so future FK additions do not silently leave stale rows.
    """

    warehouse_tables = set(_warehouse_table_names(session))
    tables = _all_prewarehouse_tables(session)
    disabled: list[tuple[str, str]] = []
    for table, trigger in APPEND_ONLY_TRIGGERS:
        if table not in tables:
            continue
        session.execute(
            text(f'ALTER TABLE "{table}" DISABLE TRIGGER "{trigger}"')
        )
        disabled.append((table, trigger))
    deleted: dict[str, int] = defaultdict(int)
    try:
        pending = list(tables)
        rounds = 0
        while pending:
            progressed = False
            remaining: list[str] = []
            for table in pending:
                savepoint = session.begin_nested()
                try:
                    condition = _table_scope_condition(table, warehouse_tables)
                    result = session.execute(
                        text(f'DELETE FROM "{table}" WHERE {condition}'),
                        {"wid": DEMO_WAREHOUSE_ID},
                    )
                    savepoint.commit()
                    deleted[table] += int(result.rowcount or 0)
                    if result.rowcount:
                        progressed = True
                except Exception:
                    savepoint.rollback()
                    remaining.append(table)
            if remaining and not progressed:
                raise DemoSeedError(
                    "无法清理演示仓旧数据，以下表仍受外键约束: "
                    + ", ".join(remaining)
                )
            pending = remaining
            rounds += 1
            if rounds > 60:
                raise DemoSeedError("清理演示仓旧数据超过事务轮次上限")
    finally:
        for table, trigger in disabled:
            session.execute(
                text(f'ALTER TABLE "{table}" ENABLE TRIGGER "{trigger}"')
            )
    # Global manufacturer master: remove only the obsolete F223/F228 demo row.
    result = session.execute(
        text(
            "DELETE FROM shipyard_manufacturers WHERE name LIKE :marker"
        ),
        {"marker": OLD_DEMO_MANUFACTURER_MARKER},
    )
    if result.rowcount:
        deleted["shipyard_manufacturers"] += int(result.rowcount)
    return dict(deleted)


def _append_demo_warehouse_to_accounts(session) -> tuple[int, list[str]]:
    added: list[str] = []
    for username, _role in DEMO_ACCOUNTS:
        current = session.execute(
            text(
                "SELECT warehouse_ids FROM users WHERE username = :username"
            ),
            {"username": username},
        ).scalar_one()
        values = [int(value) for value in (current or [])]
        if DEMO_WAREHOUSE_ID not in values:
            session.execute(
                text(
                    "UPDATE users SET warehouse_ids = array_append("
                    "COALESCE(warehouse_ids, ARRAY[]::integer[]), :wid) "
                    "WHERE username = :username"
                ),
                {"wid": DEMO_WAREHOUSE_ID, "username": username},
            )
            added.append(username)
    return DEMO_WAREHOUSE_ID, added


# --------------------------------------------------------------------------
# Seeding steps (existing public HTTP APIs)
# --------------------------------------------------------------------------


def _ensure_manufacturers(client, manager_headers) -> list[dict]:
    listing = _get_json(
        client,
        manager_headers,
        f"{BASE}/manufacturers",
        query={"include_inactive": "true"},
        label="list manufacturers",
    )
    existing = {
        str(item["name"]).lower(): item for item in listing.get("items", [])
    }
    result: list[dict] = []
    for target in MANUFACTURERS:
        found = existing.get(target["name"].lower())
        if found is None:
            created = _post_json(
                client,
                manager_headers,
                f"{BASE}/manufacturers",
                dict(target),
                expected=201,
                label=f"create manufacturer {target['name']}",
            )
            result.append(created)
            continue
        patch = {
            field: target[field]
            for field in ("name", "contact_name", "phone", "address", "is_active")
            if found.get(field) != target[field]
        }
        if patch:
            updated = _patch_json(
                client,
                manager_headers,
                f"{BASE}/manufacturers/{found['manufacturer_id']}",
                patch,
                expected=200,
                label=f"update manufacturer {target['name']}",
            )
            result.append(updated)
        else:
            result.append(found)
    return result


def _create_masters(client, outbound, *, warehouse_id: int) -> dict:
    resources = []
    for name, remark in DELIVERY_RESOURCES:
        body = _post_json(
            client,
            outbound,
            f"{BASE}/delivery-resources",
            {"warehouse_id": warehouse_id, "name": name, "remark": remark},
            expected=201,
            label=f"create resource {name}",
        )
        resources.append(body["id"])
    workers = []
    for name, remark in DELIVERY_WORKERS:
        body = _post_json(
            client,
            outbound,
            f"{BASE}/delivery-workers",
            {"warehouse_id": warehouse_id, "name": name, "remark": remark},
            expected=201,
            label=f"create worker {name}",
        )
        workers.append(body["id"])
    return {"resources": resources, "workers": workers}


def _import_delivery_workbooks(client, headers, *, warehouse_id: int) -> list[dict]:
    imports = []
    for workbook in _delivery_imports():
        response = client.post(
            IMPORT_URL,
            data={
                "warehouse_id": str(warehouse_id),
                "file": (
                    BytesIO(_delivery_xlsx_bytes(workbook["rows"])),
                    workbook["file_name"],
                ),
            },
            headers=headers,
            content_type="multipart/form-data",
        )
        body = _json(response, 201, f"import {workbook['file_name']}")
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
) -> list[dict]:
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
        _require(
            closed["session"]["status"] == "CLOSED",
            f"清点会话 {note} 关闭后状态不符",
        )
        sessions.append(
            {
                "session_id": session_id,
                "delivery_note_no": note,
                "status": closed["session"]["status"],
            }
        )
    return sessions


def _import_daily_needs(client, outbound, *, warehouse_id: int) -> dict:
    response = client.post(
        f"{DAILY_URL}/import",
        data={
            "warehouse_id": str(warehouse_id),
            "file": (
                BytesIO(_need_xlsx_bytes()),
                "船厂日需表-20261229.xlsx",
            ),
        },
        headers=outbound,
        content_type="multipart/form-data",
    )
    body = _json(response, 200, "import daily needs xlsx")
    _require(
        body.get("sheets_processed") == ["管电", "铁舾"],
        f"日需导入处理 sheet 不符: {body.get('sheets_processed')}",
    )
    _require(body.get("rows_read") == 13, "日需导入读取行数应为 13")
    _require(body.get("merged_rows") == 13, "日需导入合并行数应为 13")
    _require(body.get("created") == 13, "日需导入落库数量应为 13")
    _require(body.get("warnings") == [], f"日需导入出现警告: {body.get('warnings')}")
    _require(
        body.get("assignments_updated") == 12,
        f"日需导入资源匹配应为 12 行: {body.get('assignments_updated')}",
    )
    return body


def _need_ids_by_key(client, viewer, warehouse_id: int) -> dict[str, dict]:
    listing = _get_json(
        client,
        viewer,
        DAILY_URL,
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="list daily needs after import",
    )
    _require(listing["total"] == 13, f"日需列表数量应为 13: {listing['total']}")
    items = {}
    for item in listing["items"]:
        key = _need_key(item["ship_no"], item["pallet_no"])
        _require(key not in items, f"日需重复: {key}")
        items[key] = item
    _require(
        set(items) == set(EXPECTED_NEED_STATUS),
        "日需集合与数据集清单不符（可能导入了隐藏 Sheet1）",
    )
    return items


def _apply_daily_workflow(
    client,
    *,
    outbound,
    manager,
    need_ids: dict[str, str],
) -> None:
    for key in (*NEED_PENDING_KEYS, *NEED_REJECT_REASONS, *NEED_APPROVED_KEYS):
        _post_json(
            client,
            outbound,
            f"{DAILY_URL}/{need_ids[key]}/application/submit",
            {},
            expected=200,
            label=f"submit daily need {key}",
        )
    for key, reason in NEED_REJECT_REASONS.items():
        _post_json(
            client,
            manager,
            f"{DAILY_URL}/{need_ids[key]}/application/reject",
            {"reason": reason},
            expected=200,
            label=f"reject daily need {key}",
        )
    for key in NEED_APPROVED_KEYS:
        _post_json(
            client,
            manager,
            f"{DAILY_URL}/{need_ids[key]}/application/approve",
            {},
            expected=200,
            label=f"approve daily need {key}",
        )
    # The rejected row can be edited and resubmitted later; fill its missing
    # contact data so the UI can show a readable rejected example.
    rejected_key = _need_key("H1405", "D20FP140143")
    _patch_json(
        client,
        outbound,
        f"{DAILY_URL}/{need_ids[rejected_key]}",
        {"contact_name": "陈志明", "contact_phone": "13900000007"},
        expected=200,
        label="fill contact on rejected daily need",
    )


def _stock_objects(client, viewer, warehouse_id: int) -> list[dict]:
    body = _get_json(
        client,
        viewer,
        STOCK_URL,
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="list in-stock objects",
    )
    return list(body["objects"])


def _move_one_object(client, outbound, viewer, warehouse_id: int) -> dict:
    objects = _stock_objects(client, viewer, warehouse_id)
    target = next(
        obj
        for obj in objects
        if obj["object_type"] == "PALLET"
        and obj["pallet_no"] == "D20FP140145"
    )
    moved = _post_json(
        client,
        outbound,
        f"{STOCK_URL}/{target['object_id']}/moves",
        {
            "to_location": "D20-A05",
            "note": "管电托盘集中至A区，便于早班配送",
        },
        expected=201,
        label="move D20FP140145 to D20-A05",
    )
    return {
        "object_id": target["object_id"],
        "from": "D20-B01",
        "to": "D20-A05",
        "move_id": str(moved.get("move", {}).get("move_id", "")),
    }


def _upload_order_photo(client, headers, order_id: str) -> str:
    response = client.post(
        f"{ORDER_URL}/{order_id}/label-photos",
        data={"file": (BytesIO(SYNTHETIC_PNG), "outbound-label.png")},
        headers=headers,
        content_type="multipart/form-data",
    )
    body = _json(response, 201, "upload synthetic outbound label photo")
    return str(body["photo"]["photo_id"])


def _confirm_line(
    client,
    headers,
    *,
    order_id: str,
    line_id: str,
    mode: str,
    allocations: list[dict] | None = None,
    label: str = "confirm outbound line",
) -> dict:
    photo_id = _upload_order_photo(client, headers, order_id)
    payload = {
        "client_request_id": f"B230-{uuid.uuid4()}",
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
        label=label,
    )


def _order_detail(client, headers, order_id: str) -> dict:
    return _get_json(
        client,
        headers,
        f"{ORDER_URL}/{order_id}",
        label=f"read order {order_id}",
    )


def _advance_logistics(client, headers, order_id: str, stages) -> dict:
    last = None
    for stage in stages:
        payload = {"client_request_id": f"B230-{stage.upper()}-{uuid.uuid4()}"}
        if stage == "handover":
            payload["counterparty"] = "船厂船装部"
        elif stage == "signoff":
            payload["counterparty"] = "船东监造组"
        last = _post_json(
            client,
            headers,
            f"{ORDER_URL}/{order_id}/{stage}",
            payload,
            expected=201,
            label=f"{stage} order {order_id}",
        )
    _require(last is not None, "物流阶段为空")
    return last


def _create_daily_orders(
    client,
    *,
    outbound,
    viewer,
    warehouse_id: int,
    need_ids: dict[str, str],
) -> dict:
    objects = _stock_objects(client, viewer, warehouse_id)
    pallet_object_ids = {
        obj["pallet_no"]: obj["object_id"]
        for obj in objects
        if obj["object_type"] == "PALLET"
    }
    orders: dict[str, dict] = {}
    for spec in DAILY_ORDERS:
        need_id = need_ids[spec["need_key"]]
        created = _post_json(
            client,
            outbound,
            ORDER_URL,
            {
                "warehouse_id": warehouse_id,
                "source_document_no": spec["source"],
                "daily_need_ids": [need_id],
                "lines": [
                    {
                        "ship_no": ship,
                        "pallet_no": pallet,
                        "material_spec": material_spec,
                        "requested_quantity": quantity,
                    }
                    for ship, pallet, material_spec, quantity in spec["lines"]
                ],
            },
            expected=201,
            label=f"create daily order {spec['key']}",
        )
        order_id = str(created["order_id"])
        lines_by_spec = {
            line["material_spec"]: line["line_id"] for line in created["lines"]
        }
        for ship, pallet, material_spec, quantity in spec["lines"]:
            line_id = lines_by_spec[material_spec]
            if spec["mode"] == "SPEC":
                allocations = [
                    {
                        "object_id": pallet_object_ids[pallet],
                        "material_spec": material_spec,
                        "quantity": quantity,
                    }
                ]
            else:
                allocations = None
            _confirm_line(
                client,
                outbound,
                order_id=order_id,
                line_id=line_id,
                mode=spec["mode"],
                allocations=allocations,
                label=f"confirm {spec['key']} {material_spec}",
            )
        detail = _order_detail(client, outbound, order_id)
        _require(
            detail["status"] == "COMPLETED",
            f"出库单 {spec['key']} 确认后状态不是 COMPLETED",
        )
        if spec["stages"]:
            _advance_logistics(client, outbound, order_id, spec["stages"])
        withdrawal = None
        if spec["withdraw"]:
            withdrawal = _post_json(
                client,
                outbound,
                f"{ORDER_URL}/{order_id}/withdraw",
                {
                    "client_request_id": f"B230-WITHDRAW-{uuid.uuid4()}",
                    "reason": "日需计划调整，签收前整单撤回",
                },
                expected=201,
                label=f"withdraw {spec['key']}",
            )
            _require(
                withdrawal.get("withdrawn") is True,
                f"撤回 {spec['key']} 未标记 withdrawn",
            )
        orders[spec["key"]] = {"order_id": order_id}
    return orders


def _upload_outbound_import(client, headers, warehouse_id: int, workbook: dict) -> dict:
    response = client.post(
        OUTBOUND_IMPORT_URL,
        data={
            "warehouse_id": str(warehouse_id),
            "file": (
                BytesIO(_outbound_xlsx_bytes(workbook)),
                workbook["file_name"],
            ),
        },
        headers=headers,
        content_type="multipart/form-data",
    )
    body = _json(response, 201, f"upload outbound import {workbook['file_name']}")
    _require(body.get("status") == "PARSED", "出库导入上传后状态不是 PARSED")
    _require(body.get("error_count") == 0, f"出库导入存在错误行: {workbook['file_name']}")
    _require(
        body.get("row_count") == len(workbook["lines"]),
        f"出库导入行数不符: {workbook['file_name']}",
    )
    return body


def _create_pickup_orders(
    client,
    *,
    outbound,
    viewer,
    warehouse_id: int,
) -> tuple[dict, dict]:
    objects = _stock_objects(client, viewer, warehouse_id)
    pallet_object_ids = {
        obj["pallet_no"]: obj["object_id"]
        for obj in objects
        if obj["object_type"] == "PALLET"
    }
    orders: dict[str, dict] = {}
    preview: dict = {}
    names = ("pickup_signed", "pickup_loaded", "pickup_shipped")
    for workbook in _outbound_imports():
        uploaded = _upload_outbound_import(client, outbound, warehouse_id, workbook)
        import_id = str(uploaded["import_id"])
        if workbook.get("preview_only"):
            preview = {
                "import_id": import_id,
                "file_name": workbook["file_name"],
                "source_document_no": workbook["source_document_no"],
                "status": uploaded["status"],
            }
            continue
        confirmed = _post_json(
            client,
            outbound,
            f"{OUTBOUND_IMPORT_URL}/{import_id}/confirm",
            None,
            expected=201,
            label=f"confirm outbound import {workbook['file_name']}",
        )
        order = confirmed["order"]
        order_id = str(order["order_id"])
        if workbook["mode"] == "SPEC":
            allocation_by_spec = {
                spec: (pallet, qty)
                for pallet, spec, qty in workbook.get("allocations", ())
            }
            for line in order["lines"]:
                # SPEC 行不匹配在库托盘对象（托盘号为“零星提货”），确认时必须
                # 明确分配某个托盘对象的规格数量。
                alloc_pallet, alloc_qty = allocation_by_spec[line["material_spec"]]
                _confirm_line(
                    client,
                    outbound,
                    order_id=order_id,
                    line_id=line["line_id"],
                    mode="SPEC",
                    allocations=[
                        {
                            "object_id": pallet_object_ids[alloc_pallet],
                            "material_spec": line["material_spec"],
                            "quantity": alloc_qty,
                        }
                    ],
                    label=f"confirm pickup {workbook['source_document_no']}",
                )
        else:
            for line in order["lines"]:
                _confirm_line(
                    client,
                    outbound,
                    order_id=order_id,
                    line_id=line["line_id"],
                    mode="PALLET",
                    allocations=None,
                    label=f"confirm pickup {workbook['source_document_no']}",
                )
        detail = _order_detail(client, outbound, order_id)
        _require(detail["status"] == "COMPLETED", "自提出库单确认后状态不是 COMPLETED")
        if workbook["source_document_no"] == "QD-TH-20261226-01":
            name = names[0]
            _advance_logistics(
                client, outbound, order_id,
                ("loading", "shipment", "handover", "signoff"),
            )
        elif workbook["source_document_no"] == "QD-TH-20261227-02":
            name = names[1]
        else:
            name = names[2]
            _advance_logistics(client, outbound, order_id, ("loading", "shipment"))
        orders[name] = {"order_id": order_id, "import_id": import_id}
    return orders, preview


# --------------------------------------------------------------------------
# Self verification
# --------------------------------------------------------------------------


def _no_legacy_markers(session) -> None:
    markers = ("%FC-1798524158492-1-G3NJA%", "%DEMO-QD-%", "%演示%", "%合成%", "%测试%")
    warehouse_tables = set(_warehouse_table_names(session))
    tables = _all_prewarehouse_tables(session)
    for table in tables:
        columns = [
            row[0]
            for row in session.execute(
                text(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_schema = 'public' AND table_name = :table "
                    "AND data_type IN ('character varying','text','character') "
                    "ORDER BY ordinal_position"
                ),
                {"table": table},
            )
        ]
        if not columns:
            continue
        hits = 0
        for marker in markers:
            marker_condition = " OR ".join(
                f'"{column}" LIKE :marker' for column in columns
            )
            hits += int(
                session.execute(
                    text(
                        f'SELECT COUNT(*) FROM "{table}" WHERE '
                        f"({_table_scope_condition(table, warehouse_tables)}) "
                        f"AND ({marker_condition})"
                    ),
                    {"wid": DEMO_WAREHOUSE_ID, "marker": marker},
                ).scalar_one()
            )
        _require(hits == 0, f"演示仓表 {table} 仍含旧合成/测试标记 {hits} 处")


def _self_verify(
    client,
    *,
    headers: dict[str, dict[str, str]],
    session,
    preflight: dict,
    warehouse_id: int,
    warehouse_created: bool,
    accounts_added: list[str],
    need_ids: dict[str, str],
    orders: dict,
    pickup_orders: dict,
    preview_import: dict,
    delivery_imports: list[dict],
    sessions: list[dict],
    masters: dict,
    manufacturers: list[dict],
    move: dict,
) -> dict:
    admin = headers["admin"]
    receiver = headers["receiver"]
    outbound = headers["outbound"]
    viewer = headers["viewer"]

    warehouse = _get_json(
        client,
        admin,
        f"/api/admin/warehouses/{warehouse_id}",
        label="verify demo warehouse",
    )["warehouse"]
    _require(warehouse["warehouse_code"] == DEMO_WAREHOUSE_CODE, "仓库编码不符")
    _require(warehouse["warehouse_name"] == DEMO_WAREHOUSE_NAME, "仓库名称应为启东前置仓")
    _require(warehouse["is_active"] is True, "仓库未启用")

    # Manufacturers (global master): 3 active + 1 inactive target rows.
    all_mfr = _get_json(
        client,
        admin,
        f"{BASE}/manufacturers",
        query={"include_inactive": "true"},
        label="verify manufacturers",
    )
    by_name = {item["name"]: item for item in all_mfr.get("items", [])}
    for target in MANUFACTURERS:
        _require(target["name"] in by_name, f"缺少厂家档案 {target['name']}")
        _require(
            bool(by_name[target["name"]]["is_active"]) == bool(target["is_active"]),
            f"厂家启停状态不符 {target['name']}",
        )
        _require(
            by_name[target["name"]]["contact_name"] == target["contact_name"],
            f"厂家联系人字段不符 {target['name']}",
        )
        _require(
            by_name[target["name"]]["phone"] == target["phone"],
            f"厂家电话字段不符 {target['name']}",
        )
    active_mfr = _get_json(
        client,
        admin,
        f"{BASE}/manufacturers",
        label="verify active manufacturers",
    )
    active_names = {item["name"] for item in active_mfr.get("items", [])}
    for target in MANUFACTURERS:
        if target["is_active"]:
            _require(target["name"] in active_names, f"默认厂家列表缺少 {target['name']}")
        else:
            _require(target["name"] not in active_names, "停用厂家不应出现在默认列表")

    # Masters.
    listed_resources = _get_json(
        client,
        outbound,
        f"{BASE}/delivery-resources",
        query={"warehouse_id": warehouse_id},
        label="verify resources",
    )
    listed_workers = _get_json(
        client,
        outbound,
        f"{BASE}/delivery-workers",
        query={"warehouse_id": warehouse_id},
        label="verify workers",
    )
    _require(
        [item["name"] for item in listed_resources["items"]]
        == [name for name, _remark in DELIVERY_RESOURCES],
        "配送资源清单不符",
    )
    _require(
        [item["name"] for item in listed_workers["items"]]
        == [name for name, _remark in DELIVERY_WORKERS],
        "配送员清单不符",
    )

    # Inbound imports, sessions and exceptions.
    inbound_imports = _get_json(
        client,
        receiver,
        f"{BASE}/imports",
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify inbound imports",
    )
    _require(inbound_imports["total"] == 3, "交货明细导入批次应为 3")
    _require(
        {item["source_file_name"] for item in inbound_imports["items"]}
        == {item["file_name"] for item in _delivery_imports()},
        "交货明细导入文件名不符",
    )
    _require(
        sum(int(item["accepted_row_count"]) for item in inbound_imports["items"]) == 19,
        "交货明细导入接收行数合计应为 19",
    )
    _require(
        any(int(item["pool_count"]) == 1 for item in inbound_imports["items"]),
        "应有一个无托盘散件货池对象",
    )

    exception_list = _get_json(
        client,
        receiver,
        f"{BASE}/inbound-exceptions",
        query={"warehouse_id": warehouse_id, "status": "OPEN", "limit": 200},
        label="verify open inbound exceptions",
    )
    _require(exception_list["total"] == 3, "OPEN 入库异常应为 3 条")
    by_type = {item["type"]: item for item in exception_list["items"]}
    _require(set(by_type) == {"SHORT", "OVER", "NOT_ARRIVED"}, "入库异常类型不符")
    expected_exc = {
        "SHORT": ("D20FP140143", "8", "6", "-2", "SH-20261222-01"),
        "OVER": ("124FE110123", "5", "6", "1", "SH-20261223-02"),
        "NOT_ARRIVED": ("E19FE261504", "4", "0", "-4", "SH-20261224-03"),
    }
    for kind, (pallet, expected_q, actual_q, diff_q, note) in expected_exc.items():
        item = by_type[kind]
        _require(item["status"] == "OPEN", f"{kind} 异常应为 OPEN")
        _require(item["pallet_no"] == pallet, f"{kind} 异常托盘不符")
        _require(item["delivery_note_no"] == note, f"{kind} 异常送货单不符")
        _require(Decimal(str(item["expected_quantity"])) == Decimal(expected_q), f"{kind} 预期数量不符")
        _require(Decimal(str(item["actual_quantity"])) == Decimal(actual_q), f"{kind} 实收数量不符")
        _require(Decimal(str(item["difference_quantity"])) == Decimal(diff_q), f"{kind} 差异不符")
    short_detail = _get_json(
        client,
        receiver,
        f"{BASE}/inbound-exceptions/{by_type['SHORT']['exception_id']}",
        label="verify short exception detail",
    )
    _require(bool(short_detail.get("source_refs")), "短收异常缺少来源引用")

    # Pool list.
    pools = _get_json(
        client,
        receiver,
        f"{BASE}/pools",
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify pools",
    )
    _require(pools["total"] == 1, "货池数量应为 1")
    pool = pools["pools"][0]
    _require(pool["ship_no"] == "H2615", "货池船号不符")
    _require(pool["item_name"] == "法兰", "货池物资名称不符")
    _require(pool["specification"] == "法兰", "货池规格不符")
    _require(int(pool["line_count"]) == 2, "货池来源行数应为 2")
    _require(Decimal(str(pool["listed_quantity_total"])) == Decimal("5"), "货池清单数量不符")

    # In-stock balances.
    stock_body = _get_json(
        client,
        receiver,
        STOCK_URL,
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify in-stock",
    )
    expected_arrival = _expected_arrival()
    expected_received = _expected_received()
    _require(stock_body["total"] == 15, "在库对象应为 14 个托盘对象 + 1 个货池对象")
    actual_stock: dict[tuple[str, str, str], dict] = {}
    actual_total = Decimal("0")
    outbound_total = Decimal("0")
    withdrawn_total = Decimal("0")
    remaining_total = Decimal("0")
    object_by_pallet: dict[str, dict] = {}
    for obj in stock_body["objects"]:
        _require(bool(obj["sources"]), f"在库对象 {obj['object_id']} 缺少来源")
        _require(len(obj["import_ids"]) >= 1, "在库对象缺少导入 id")
        if obj["object_type"] == "PALLET":
            identity = ("PALLET", obj["pallet_no"])
            object_by_pallet[obj["pallet_no"]] = obj
        else:
            identity = ("DRAWING", obj["drawing_no"])
        _require(
            bool(obj["actual_storage_locations"]),
            f"在库对象 {identity} 缺少当前库位",
        )
        for spec in obj["specifications"]:
            key = (identity[0], identity[1], spec["material_spec"])
            _require(key not in actual_stock, f"在库对象规格重复: {key}")
            actual = Decimal(spec["actual_quantity"])
            sent = Decimal(spec["outbound_quantity"])
            withdrawn = Decimal(spec["withdrawn_quantity"])
            remaining = Decimal(spec["remaining_quantity"])
            expected_sent = EXPECTED_OUTBOUND_NET.get(key, Decimal("0"))
            expected_withdrawn = EXPECTED_OUTBOUND_WITHDRAWN.get(key, Decimal("0"))
            expected_remaining = expected_received[key] - expected_sent
            _require(actual == expected_received[key], f"实收数量不符: {key}")
            _require(sent == expected_sent, f"净已出数量不符: {key}")
            _require(withdrawn == expected_withdrawn, f"撤回数量不符: {key}")
            _require(remaining == expected_remaining, f"剩余数量不符: {key}")
            if remaining == 0:
                expected_status = "OUTBOUND"
            elif sent > 0:
                expected_status = "PARTIAL_OUT"
            else:
                expected_status = "IN_STOCK"
            _require(spec["stock_status"] == expected_status, f"库存状态不符: {key}")
            actual_stock[key] = {
                "actual": actual,
                "outbound": sent,
                "withdrawn": withdrawn,
                "remaining": remaining,
                "status": spec["stock_status"],
            }
            actual_total += actual
            outbound_total += sent
            withdrawn_total += withdrawn
            remaining_total += remaining
    _require(set(actual_stock) == set(expected_received), "在库对象×规格集合不符")
    _require(
        set(expected_arrival) - set(expected_received) == {("PALLET", "E19FE261504", "格栅板")},
        "未到货规格集合不符",
    )
    _require(actual_total == Decimal("91"), "实收合计应为 91")
    _require(outbound_total == Decimal("62"), "净已出合计应为 62")
    _require(withdrawn_total == Decimal("6"), "撤回合计应为 6")
    _require(remaining_total == Decimal("29"), "剩余合计应为 29")
    _require(sum(expected_arrival.values()) == Decimal("96"), "清单预期合计应为 96")

    moved = object_by_pallet["D20FP140145"]
    _require(
        moved["actual_storage_locations"] == ["D20-A05"],
        "移库后当前库位应为 D20-A05",
    )
    _require(len(moved["storage_moves"]) == 1, "移库历史应恰好 1 条")
    move_history = moved["storage_moves"][0]
    _require(
        move_history["from_locations"] == ["D20-B01"]
        and move_history["to_location"] == "D20-A05",
        "移库历史起止库位不符",
    )
    _require(move_history["moved_by"] == "demo_shipyard_manager", "移库操作人不符")

    # Filter options and classic exact filters.
    options = _get_json(
        client,
        receiver,
        f"{STOCK_URL}/filter-options",
        query={"warehouse_id": warehouse_id},
        label="verify in-stock filter options",
    )
    _require(options["ship_no"] == ["H1405", "H1615", "H2615"], "在库船号选项不符")
    _require(options["object_type"] == ["DRAWING", "MANUAL", "PALLET"], "在库对象类型选项不符")
    _require(options["stock_status"] == ["IN_STOCK", "OUTBOUND", "PARTIAL_OUT"], "在库库存状态选项不符")
    _require(set(options["actual_storage_location"]) == {
        "124-A01", "124-A02", "124-A03", "124-B01",
        "125-A01", "126-A01",
        "D20-A01", "D20-A02", "D20-A03", "D20-A04", "D20-A05", "D20-A06",
        "E18-A01", "E18-A02", "E18-B01", "E19-B02", "E19-C01",
    }, "在库当前库位选项不符")
    _require("D20-B01" not in options["actual_storage_location"], "移库前旧库位不应出现在当前选项")
    _require("D20-A05" in options["actual_storage_location"], "移库后库位应出现")
    _require(set(options["material_spec"]) == {
        "管支架", "管托座", "铁舾件", "梯子扶手", "栏杆立柱", "格栅板", "法兰",
    }, "在库规格选项不符")
    expected_filters = (
        ({"ship_no": "H1405"}, 5),
        ({"ship_no": "H1615"}, 5),
        ({"ship_no": "H2615"}, 5),
        ({"pallet_no": "D20FP140142"}, 1),
        ({"material_spec": "管支架"}, 5),
        ({"object_type": "PALLET"}, 14),
        ({"object_type": "DRAWING"}, 1),
        ({"stock_status": "IN_STOCK"}, 5),
        ({"stock_status": "PARTIAL_OUT"}, 1),
        ({"stock_status": "OUTBOUND"}, 9),
        ({"actual_storage_location": "D20-A05"}, 1),
    )
    for query, expected_total in expected_filters:
        filtered = _get_json(
            client,
            receiver,
            STOCK_URL,
            query={"warehouse_id": warehouse_id, "limit": 200, **query},
            label=f"verify in-stock filter {query}",
        )
        _require(
            filtered["total"] == expected_total,
            f"在库筛选 {query} 数量应为 {expected_total}: {filtered['total']}",
        )
    exported = client.get(
        f"{STOCK_URL}/export",
        query_string={"warehouse_id": warehouse_id},
        headers=receiver,
    )
    _expect(exported, 200, "verify in-stock CSV export")
    export_text = exported.data.decode("utf-8-sig")
    export_lines = [line for line in export_text.splitlines() if line.strip()]
    _require(len(export_lines) == 18, "在库导出应为表头 + 17 个对象×规格行")
    _require(export_lines[0].startswith("仓库ID"), "在库导出表头不符")

    # Daily needs list / statuses / assignments.
    need_list = _get_json(
        client,
        viewer,
        DAILY_URL,
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify daily need list",
    )
    _require(need_list["total"] == 13, "日需数量应为 13")
    for item in need_list["items"]:
        key = _need_key(item["ship_no"], item["pallet_no"])
        _require(key in EXPECTED_NEED_STATUS, f"出现清单外日需: {key}")
        _require(item["application_status"] == EXPECTED_NEED_STATUS[key], f"日需 {key} 状态不符")
        _require("assignments" in item, "日需列表缺少 assignments")
    _require(all(item["pallet_no"] != "D20FP140199" for item in need_list["items"]), "隐藏 Sheet1 行不应导入")
    for key in NEED_APPROVED_KEYS:
        detail = _get_json(client, viewer, f"{DAILY_URL}/{need_ids[key]}", label=f"verify need {key}")
        _require(detail["application_status"] == "APPROVED", f"日需 {key} 未批准")
        _require(detail["decided_by"] == "demo_shipyard_manager", f"日需 {key} 审批人不符")
        _require(bool(detail["applications"]), f"日需 {key} 缺少申请快照")
        _require(bool(detail["assignments"]), f"日需 {key} 缺少资源安排")
    rejected_key = _need_key("H1405", "D20FP140143")
    rejected = _get_json(client, viewer, f"{DAILY_URL}/{need_ids[rejected_key]}", label="verify rejected need")
    _require(rejected["application_status"] == "REJECTED", "驳回日需状态不符")
    _require("联系人及联系电话为空" in (rejected["rejection_reason"] or ""), "驳回原因不可读")
    _require(rejected["contact_name"] == "陈志明", "驳回后补齐联系人未保留")
    _require(rejected["contact_phone"] == "13900000007", "驳回后补齐电话未保留")
    draft_blank = next(
        item for item in need_list["items"]
        if item["pallet_no"] == "D20FP140142"
    )
    _require(draft_blank["application_status"] == "DRAFT", "待补齐日需应为 DRAFT")
    _require(draft_blank["contact_name"] is None and draft_blank["contact_phone"] is None, "待补齐日需应保留空白联系人")
    draft_no_resource = next(
        item for item in need_list["items"]
        if item["pallet_no"] == "D20FP140144"
    )
    _require(draft_no_resource["assignments"] == [], "待人工分配资源的日需不应有资源")
    for key in list(EXPECTED_NEED_STATUS)[:3]:
        history = _get_json(
            client, viewer, f"{DAILY_URL}/{need_ids[key]}/history", label=f"verify need history {key}"
        )
        _require(
            any(event["type"] == "CREATED" for event in history["items"]),
            f"日需 {key} 缺少 CREATED 历史",
        )
    rejected_history = _get_json(
        client, viewer, f"{DAILY_URL}/{need_ids[rejected_key]}/history", label="verify rejected history"
    )
    _require(any(event["type"] == "REJECTED" for event in rejected_history["items"]), "驳回日需缺少 REJECTED 历史")
    signed_need_key = _need_key("H1405", "D20FP140145")
    signed_need = _get_json(
        client, viewer, f"{DAILY_URL}/{need_ids[signed_need_key]}", label="verify signed need"
    )
    _require(
        signed_need["outbound_order_id"] == orders["daily_signed"]["order_id"],
        "已签收日需关联出库单不符",
    )
    _require(signed_need["outbound_logistics_status"] == "SIGNED", "已签收日需物流状态不符")
    _require(signed_need["outbound_order_status"] == "COMPLETED", "已签收日需订单状态不符")
    _require(signed_need["outbound_signed_at"] is not None, "已签收日需缺少 signed_at")
    for key, order_name, logistics in (
        (_need_key("H1615", "124FE110121"), "daily_loaded", "LOADED"),
        (_need_key("H2615", "E18FP261502"), "daily_shipped", "SHIPPED"),
        (_need_key("H2615", "E18FE261503"), "daily_handed", "HANDED_OVER"),
    ):
        detail = _get_json(client, viewer, f"{DAILY_URL}/{need_ids[key]}", label=f"verify linked need {key}")
        _require(detail["outbound_order_id"] == orders[order_name]["order_id"], f"日需 {key} 关联单号不符")
        _require(detail["outbound_logistics_status"] == logistics, f"日需 {key} 物流状态不符")
        _require(detail["outbound_signed_at"] is None, f"日需 {key} 不应有 signed_at")
    released_key = _need_key("H1615", "124FE110123")
    released = _get_json(client, viewer, f"{DAILY_URL}/{need_ids[released_key]}", label="verify released need")
    _require(released["application_status"] == "APPROVED", "撤回后日需应仍为 APPROVED")
    _require(released["outbound_order_id"] is None, "撤回后日需应已释放关联")
    _require(released["outbound_logistics_status"] is None, "撤回后日需物流状态应为空")
    unlinked = _get_json(
        client, viewer, f"{DAILY_URL}/{need_ids[_need_key('H1405', 'D20FP140146')]}", label="verify approved unlinked"
    )
    _require(unlinked["outbound_order_id"] is None, "未关联的已批准日需不应有出库单")

    summary = _get_json(
        client,
        viewer,
        f"{DAILY_URL}/summary",
        query={"warehouse_id": warehouse_id},
        label="verify daily summary",
    )
    _require(summary["total"] == 13, "日需汇总 total 应为 13")
    _require(
        summary["application_status"] == {"DRAFT": 3, "PENDING": 2, "APPROVED": 6, "REJECTED": 2},
        "日需汇总四态数量不符",
    )
    _require(
        summary["approved_outbound_progress"] == {
            "UNLINKED": 2,
            "PENDING": 0,
            "PARTIAL": 0,
            "COMPLETED_NOT_LOADED": 0,
            "COMPLETED_LOADED": 1,
            "COMPLETED_SHIPPED": 1,
            "COMPLETED_HANDED_OVER": 1,
            "COMPLETED_SIGNED": 1,
        },
        "日需汇总批准进度不符",
    )
    need_options = _get_json(
        client,
        viewer,
        f"{DAILY_URL}/filter-options",
        query={"warehouse_id": warehouse_id},
        label="verify daily filter options",
    )
    _require(
        need_options["application_status"] == ["DRAFT", "PENDING", "APPROVED", "REJECTED"],
        "日需状态选项不符",
    )
    _require(set(need_options["ship_no"]) == {"H1405", "H1615", "H2615"}, "日需船号选项不符")
    _require(len(need_options["pallet_no"]) == 13, "日需托盘号选项应为 13 个")
    for query, expected_total in (
        ({"application_status": "APPROVED"}, 6),
        ({"application_status": "REJECTED"}, 2),
        ({"ship_no": "H1405"}, 5),
    ):
        filtered = _get_json(
            client,
            viewer,
            DAILY_URL,
            query={"warehouse_id": warehouse_id, "limit": 200, **query},
            label=f"verify daily filter {query}",
        )
        _require(filtered["total"] == expected_total, f"日需筛选 {query} 数量不符")

    # Outbound orders and imports.
    order_list = _get_json(
        client,
        viewer,
        ORDER_URL,
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify outbound list",
    )
    _require(order_list["total"] == 8, "出库单应为 8 张")
    by_origin: dict[str, int] = defaultdict(int)
    for item in order_list["orders"]:
        by_origin[item["origin_type"]] += 1
    _require(dict(by_origin) == {"DAILY_DELIVERY": 5, "PICKUP": 3}, "出库来源分流不符")
    for origin, expected_count in (("DAILY_DELIVERY", 5), ("PICKUP", 3)):
        filtered = _get_json(
            client,
            viewer,
            ORDER_URL,
            query={"warehouse_id": warehouse_id, "origin_type": origin, "limit": 200},
            label=f"verify order origin filter {origin}",
        )
        _require(filtered["total"] == expected_count, f"{origin} 筛选数量不符")
    order_ids = {**orders, **pickup_orders}
    for name, expected in EXPECTED_ORDER_STATE.items():
        order_id = order_ids[name]["order_id"]
        detail = _get_json(client, viewer, f"{ORDER_URL}/{order_id}", label=f"verify order {name}")
        _require(detail["origin_type"] == expected["origin"], f"出库单 {name} 来源不符")
        _require(detail["status"] == expected["status"], f"出库单 {name} 状态不符")
        _require(detail["logistics_status"] == expected["logistics"], f"出库单 {name} 物流状态不符")
        _require(detail["source_document_no"] == expected["source"], f"出库单 {name} 来源单号不符")
        _require(bool(detail.get("withdrawn")) == expected["withdrawn"], f"出库单 {name} 撤回标记不符")
        if expected["need_key"] is not None:
            _require(detail["daily_need_count"] == 1, f"出库单 {name} 应关联 1 条日需")
            _require(
                detail["daily_needs"][0]["id"] == need_ids[expected["need_key"]],
                f"出库单 {name} 关联日需不符",
            )
        else:
            _require(detail["daily_need_count"] == 0, f"自提单 {name} 不应关联日需")
            _require(detail["daily_needs"] == [], f"自提单 {name} 不应有日需摘要")
        if name == "daily_withdrawn":
            withdrawal = detail.get("withdrawal") or {}
            _require(
                withdrawal.get("released_daily_need_ids") == [need_ids[expected["need_key"]]],
                "撤回单释放日需列表不符",
            )
            _require(bool(detail.get("allocations")), "撤回单应保留原出库确认分配")

    import_list = _get_json(
        client,
        viewer,
        OUTBOUND_IMPORT_URL,
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify outbound imports",
    )
    _require(import_list["total"] == 4, "出库导入批次应为 4")
    statuses: dict[str, int] = defaultdict(int)
    for item in import_list["imports"]:
        statuses[item["status"]] += 1
    _require(dict(statuses) == {"PARSED": 1, "CONFIRMED": 3}, "出库导入状态分布不符")
    preview_detail = _get_json(
        client,
        outbound,
        f"{OUTBOUND_IMPORT_URL}/{preview_import['import_id']}",
        label="verify parsed outbound import preview",
    )
    _require(preview_detail["status"] == "PARSED", "待确认出库导入应为 PARSED")
    _require(preview_detail["can_confirm"] is True, "待确认出库导入应可确认")
    _require(len(preview_detail["rows"]) == 2, "待确认出库导入应有 2 行")
    _require(preview_detail["source_document_no"] == "QD-TH-20261228-03", "待确认导入单号不符")

    # Report overview / home page data.
    report = _get_json(
        client,
        viewer,
        f"{BASE}/reports/overview",
        query={"warehouse_id": warehouse_id},
        label="verify report overview",
    )
    _require(len(report["stock_by_ship"]) == 3, "报表按船汇总应有 3 个船号")
    _require(
        sum(Decimal(item["remaining_quantity_total"]) for item in report["stock_by_ship"]) == Decimal("29"),
        "报表按船剩余合计应为 29",
    )
    _require(len(report["locations"]) >= 10, "报表库位汇总不应为空")
    _require(report["inbound_exceptions"]["total"] == 3, "报表异常合计应为 3")
    _require(report["inbound_exceptions"]["open_count"] == 3, "报表 OPEN 异常应为 3")

    # No old synthetic visible business markers.
    _no_legacy_markers(session)

    # Unchanged scope checks.
    session.expire_all()
    accounts_after = _query_accounts(session)
    for username, before in preflight["accounts"].items():
        after = accounts_after[username]
        _require(after["role"] == before["role"], f"账号角色被改动: {username}")
        _require(after["is_active"] == before["is_active"], f"账号启用状态被改动: {username}")
        expected_ids = list(before["warehouse_ids"])
        if warehouse_id not in expected_ids:
            expected_ids.append(warehouse_id)
        _require(
            after["warehouse_ids"] == expected_ids,
            f"演示账号仓库范围改动超出追加: {username}",
        )
    expected_users = set(preflight["users_with_demo_before"]) | set(accounts_added)
    _require(
        _users_with_warehouse(session, warehouse_id) == expected_users,
        "演示仓被附加给了其他账号",
    )
    _check_other_warehouses_unchanged(session, preflight["other_warehouses"])
    other_counts_after = _snapshot_other_table_counts(session)
    if other_counts_after != preflight["other_table_counts"]:
        changed = sorted(
            table
            for table in set(other_counts_after) | set(preflight["other_table_counts"])
            if other_counts_after.get(table) != preflight["other_table_counts"].get(table)
        )
        raise DemoSeedError("非前置仓业务表行数被改动: " + ", ".join(changed))
    _require(
        _snapshot_other_manufacturers(session) == preflight["other_manufacturers"],
        "非演示厂家档案被改动",
    )

    return {
        "batch": "B230",
        "generated_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
        "warehouse": {
            "warehouse_id": warehouse_id,
            "warehouse_code": DEMO_WAREHOUSE_CODE,
            "warehouse_name": DEMO_WAREHOUSE_NAME,
            "created": warehouse_created,
        },
        "accounts": [
            {"username": username, "role": role}
            for username, role in DEMO_ACCOUNTS
        ],
        "accounts_added_warehouse": accounts_added,
        "manufacturers": [
            {
                "manufacturer_id": item.get("manufacturer_id"),
                "name": item["name"],
                "is_active": item.get("is_active"),
            }
            for item in manufacturers
        ],
        "counts": {
            "delivery_resources": 3,
            "delivery_workers": 3,
            "delivery_imports": 3,
            "delivery_import_rows": 19,
            "daily_needs": 13,
            "daily_need_statuses": {"DRAFT": 3, "PENDING": 2, "APPROVED": 6, "REJECTED": 2},
            "in_stock_objects": 15,
            "in_stock_spec_buckets": len(expected_received),
            "stock_actual_total": "91",
            "stock_outbound_net_total": "62",
            "stock_withdrawn_total": "6",
            "stock_remaining_total": "29",
            "inbound_exceptions": {"SHORT": 1, "OVER": 1, "NOT_ARRIVED": 1},
            "outbound_orders": 8,
            "outbound_origins": {"DAILY_DELIVERY": 5, "PICKUP": 3},
            "outbound_imports": {"CONFIRMED": 3, "PARSED": 1},
            "stock_moves": 1,
            "pools": 1,
            "arrival_expected_total": "96",
            "arrival_actual_total": "91",
        },
        "ids": {
            "delivery_resource_ids": masters["resources"],
            "delivery_worker_ids": masters["workers"],
            "delivery_imports": delivery_imports,
            "count_sessions": sessions,
            "daily_need_ids": need_ids,
            "outbound_order_ids": {
                name: item["order_id"] for name, item in order_ids.items()
            },
            "outbound_pickup_import_ids": {
                name: item["import_id"] for name, item in pickup_orders.items()
            },
            "outbound_import_preview": preview_import,
            "stock_move": move,
        },
        "order_summary": {
            name: {
                "order_id": order_ids[name]["order_id"],
                "origin_type": state["origin"],
                "status": state["status"],
                "logistics_status": state["logistics"],
                "withdrawn": state["withdrawn"],
                "source_document_no": state["source"],
                "linked_need_id": (
                    need_ids[state["need_key"]]
                    if state["need_key"] is not None
                    else None
                ),
            }
            for name, state in EXPECTED_ORDER_STATE.items()
        },
        "business_keys": {
            "delivery_notes": ["SH-20261222-01", "SH-20261223-02", "SH-20261224-03"],
            "ships": ["H1405", "H1615", "H2615"],
            "daily_need_keys": sorted(EXPECTED_NEED_STATUS),
            "outbound_source_documents": sorted(
                state["source"] for state in EXPECTED_ORDER_STATE.values()
            ),
        },
        "verification": {
            "other_warehouses_unchanged": True,
            "other_accounts_unchanged": True,
            "other_tables_unchanged": True,
            "other_manufacturers_unchanged": True,
            "no_legacy_markers": True,
            "filter_options_and_exact_filters": True,
            "csv_export_non_empty": True,
            "stock_actual_equals_net_outbound_plus_remaining": "91=62+29",
            "withdrawn_stock_restored": True,
            "released_daily_need": True,
            "move_history_current_location": True,
            "report_overview_has_data": True,
            "hidden_sheet_not_imported": True,
        },
    }


# --------------------------------------------------------------------------
# Seed orchestration
# --------------------------------------------------------------------------


def _seed(
    client,
    session,
    *,
    preflight: dict,
    password: str,
) -> dict:
    session.commit()
    admin = _login(client, "demo_shipyard_admin", password)
    first_headers = {"admin": admin}
    before_counts = dict(preflight["demo_counts_before"])
    cleaned_rows = _clean_demo_warehouse(session)
    warehouse_created = preflight["existing_warehouse"] is None
    if warehouse_created:
        created = _post_json(
            client,
            first_headers["admin"],
            "/api/admin/warehouses",
            {
                "warehouse_code": DEMO_WAREHOUSE_CODE,
                "warehouse_name": DEMO_WAREHOUSE_NAME,
                "address": DEMO_WAREHOUSE_ADDRESS,
            },
            expected=201,
            label="create demo warehouse",
        )
        _require(
            int(created["warehouse_id"]) == DEMO_WAREHOUSE_ID,
            "新建演示仓未获得预期的 warehouse_id=3",
        )
    else:
        session.execute(
            text(
                "UPDATE warehouses SET warehouse_name = :name, address = :address "
                "WHERE warehouse_id = :wid AND warehouse_code = :code"
            ),
            {
                "name": DEMO_WAREHOUSE_NAME,
                "address": DEMO_WAREHOUSE_ADDRESS,
                "wid": DEMO_WAREHOUSE_ID,
                "code": DEMO_WAREHOUSE_CODE,
            },
        )
    _wid, accounts_added = _append_demo_warehouse_to_accounts(session)
    session.commit()

    headers = {
        "admin": first_headers["admin"],
        "manager": _login(client, "demo_shipyard_manager", password),
        "receiver": _login(client, "demo_shipyard_receiver", password),
        "outbound": _login(client, "demo_shipyard_outbound", password),
        "viewer": _login(client, "demo_shipyard_viewer", password),
    }

    manufacturers = _ensure_manufacturers(client, headers["manager"])
    masters = _create_masters(
        client, headers["outbound"], warehouse_id=DEMO_WAREHOUSE_ID
    )

    delivery_imports = _import_delivery_workbooks(
        client, headers["manager"], warehouse_id=DEMO_WAREHOUSE_ID
    )
    sessions = _register_arrivals(
        client,
        headers["manager"],
        warehouse_id=DEMO_WAREHOUSE_ID,
        imports=delivery_imports,
    )
    print("[B230] delivery imports=3 (19 rows), count sessions closed=3", flush=True)
    print("[B230] inbound exceptions: SHORT=1 OVER=1 NOT_ARRIVED=1", flush=True)

    need_import = _import_daily_needs(
        client, headers["outbound"], warehouse_id=DEMO_WAREHOUSE_ID
    )
    need_items = _need_ids_by_key(client, headers["viewer"], DEMO_WAREHOUSE_ID)
    need_ids = {key: item["id"] for key, item in need_items.items()}
    _apply_daily_workflow(
        client,
        outbound=headers["outbound"],
        manager=headers["manager"],
        need_ids=need_ids,
    )
    print(
        "[B230] daily needs imported from visible sheets 管电/铁舾: 13 "
        f"(created={need_import['created']}); statuses DRAFT=3 PENDING=2 APPROVED=6 REJECTED=2",
        flush=True,
    )

    move = _move_one_object(
        client, headers["manager"], headers["viewer"], DEMO_WAREHOUSE_ID
    )
    orders = _create_daily_orders(
        client,
        outbound=headers["outbound"],
        viewer=headers["viewer"],
        warehouse_id=DEMO_WAREHOUSE_ID,
        need_ids=need_ids,
    )
    pickup_orders, preview_import = _create_pickup_orders(
        client,
        outbound=headers["outbound"],
        viewer=headers["viewer"],
        warehouse_id=DEMO_WAREHOUSE_ID,
    )
    print(
        "[B230] outbound orders=8 (DAILY_DELIVERY=5, PICKUP=3), "
        "outbound imports=4 (CONFIRMED=3, PARSED=1)",
        flush=True,
    )

    manifest = _self_verify(
        client,
        headers=headers,
        session=session,
        preflight=preflight,
        warehouse_id=DEMO_WAREHOUSE_ID,
        warehouse_created=warehouse_created,
        accounts_added=accounts_added,
        need_ids=need_ids,
        orders=orders,
        pickup_orders=pickup_orders,
        preview_import=preview_import,
        delivery_imports=delivery_imports,
        sessions=sessions,
        masters=masters,
        manufacturers=manufacturers,
        move=move,
    )
    print("[B230] self-verify PASS", flush=True)
    after_counts = _demo_table_counts(session, DEMO_WAREHOUSE_ID)
    manifest["counts"]["rows_before_cleanup"] = before_counts
    manifest["counts"]["rows_after"] = after_counts
    manifest["cleanup"] = {
        "mode": "replace warehouse_id=3 prewarehouse rows and rebuild same dataset",
        "deleted_rows": cleaned_rows,
        "existing_warehouse_code": DEMO_WAREHOUSE_CODE,
        "warehouse_created": warehouse_created,
    }
    manifest["database"] = preflight["database"]
    session.commit()
    return manifest


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Rebuild the realistic DEMO-QD prewarehouse demonstration dataset. "
            "All business writes use existing public HTTP APIs inside one "
            "database transaction; warehouse_id=3 rows are replaced, never stacked."
        )
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="validate database/accounts/target and print the plan + current counts without writing",
    )
    mode.add_argument(
        "--confirm-demo",
        action="store_true",
        help="replace and rebuild the DEMO-QD (warehouse_id=3) demonstration dataset",
    )
    parser.add_argument(
        "--manifest-out",
        metavar="PATH",
        help="optional path for the post-commit JSON manifest (IDs/counts only, no credentials)",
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
            plan = {
                "mode": "dry-run",
                "database": db_name,
                "warehouse_id": DEMO_WAREHOUSE_ID,
                "warehouse_code": DEMO_WAREHOUSE_CODE,
                "warehouse_name": DEMO_WAREHOUSE_NAME,
                "existing_warehouse": preflight["existing_warehouse"],
                "warehouse_exists": preflight["existing_warehouse"] is not None,
                "current_demo_row_counts": preflight["demo_counts_before"],
                "demo_accounts": sorted(preflight["accounts"]),
                "planned": _plan_summary(),
                "note": "dry-run performs no writes; --confirm-demo replaces warehouse_id=3 data in one transaction",
            }
            print(json.dumps(plan, ensure_ascii=False, indent=2, sort_keys=True))
            return 0

        password = os.getenv("SHIPYARD_DEMO_PASSWORD", "ShipyardDemo2026!")
        manifest = _seed(
            client,
            session,
            preflight=preflight,
            password=password,
        )
        outer.commit()
        print("[B230] committed atomically", flush=True)
        print(json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True))
        if args.manifest_out:
            manifest_path = Path(args.manifest_out)
            manifest_path.parent.mkdir(parents=True, exist_ok=True)
            manifest_path.write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True)
                + "\n",
                encoding="utf-8",
            )
            print(f"[B230] manifest written: {manifest_path}")
        return 0
    except DemoSeedError as exc:
        outer.rollback()
        print(f"[B230] REFUSED/FAILED: {exc}", file=sys.stderr)
        print("[B230] transaction rolled back; no demo dataset committed", file=sys.stderr)
        return 2
    except Exception:
        outer.rollback()
        print(
            "[B230] FAILED during seed; transaction rolled back; no demo dataset committed",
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

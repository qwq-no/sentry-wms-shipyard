"""B226 daily-needs xlsx import: merge, upsert, assignments, audit and list."""

from __future__ import annotations

from datetime import datetime, timezone
from io import BytesIO
import json

from openpyxl import Workbook
import pytest

from routes.shipyard import prewarehouse_daily_needs as daily_routes
from services.shipyard import prewarehouse_daily_need_service as service
from tests.shipyard import test_prewarehouse_daily_needs as daily


IMPORT = f"{daily.NEEDS}/import"


def _headers(*, arrival: str = "absent", pairs: int = 3) -> list[str | None]:
    headers: list[str | None] = ["工程号", "分段号", "托盘号", "托盘名称", "工单状态"]
    if arrival == "blank":
        headers.append(None)
    elif arrival != "absent":
        headers.append(arrival)
    headers.extend(
        ["申请人", "部门", "配送地址", "联系人", "手机号", "需求时间"]
    )
    for number in range(1, pairs + 1):
        headers.extend([f"配送资源{number}", f"配送员{number}"])
    headers.extend(["确认人", "完成时间", "确认状态"])
    return headers


def _row(headers: list[str | None], data: dict) -> list:
    return [
        data.get("__arrival__") if header is None else data.get(header)
        for header in headers
    ]


def _workbook_bytes(sheets: list[tuple]) -> bytes:
    workbook = Workbook()
    workbook.remove(workbook.active)
    for entry in sheets:
        if len(entry) == 4:
            title, headers, rows, sheet_state = entry
        else:
            title, headers, rows = entry
            sheet_state = None
        sheet = workbook.create_sheet(title)
        if sheet_state is not None:
            sheet.sheet_state = sheet_state
        sheet.append(headers)
        for data in rows:
            sheet.append(_row(headers, data))
    buffer = BytesIO()
    workbook.save(buffer)
    workbook.close()
    return buffer.getvalue()


def _upload(
    client,
    headers,
    content: bytes | None,
    *,
    filename: str = "B226-synthetic.xlsx",
    warehouse_id: str | None = "1",
    sheet_names=None,
    extra: dict | None = None,
    content_type: str = "multipart/form-data",
):
    data: dict = {}
    if warehouse_id is not None:
        data["warehouse_id"] = str(warehouse_id)
    if content is not None:
        data["file"] = (BytesIO(content), filename)
    if sheet_names is not None:
        data["sheet_names"] = (
            json.dumps(sheet_names, ensure_ascii=False)
            if isinstance(sheet_names, list)
            else sheet_names
        )
    if extra:
        data.update(extra)
    return client.post(
        IMPORT, data=data, headers=headers, content_type=content_type
    )


def _import_ok(client, headers, content: bytes, **kwargs) -> dict:
    response = _upload(client, headers, content, **kwargs)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def _import_error(response, *, code: str | None = None, details_code: str | None = None):
    assert response.status_code == 422, response.get_json()
    body = response.get_json()
    assert body["error"] == "prewarehouse_daily_need_import_invalid", body
    assert body["message"]
    assert isinstance(body.get("details"), dict), body
    if code is not None:
        assert body["details"].get("code") == code, body
    if details_code is not None:
        assert body["details"].get("code") == details_code, body
    return body


def _need_count() -> int:
    return int(
        daily._sql_one("SELECT count(*) FROM shipyard_prewarehouse_daily_needs")[0]
    )


def _audit_count(action: str | None = None) -> int:
    if action is None:
        return int(daily._sql_one("SELECT count(*) FROM audit_log")[0])
    return int(
        daily._sql_one(
            "SELECT count(*) FROM audit_log WHERE action_type = %s", (action,)
        )[0]
    )


def _need_by_ship(client, headers, ship_no: str) -> dict:
    listed = client.get(
        daily.NEEDS,
        query_string={"warehouse_id": 1, "ship_no": ship_no, "limit": 200},
        headers=headers,
    )
    assert listed.status_code == 200, listed.get_json()
    items = listed.get_json()["items"]
    assert len(items) == 1, items
    detail = daily._detail(client, headers, items[0]["id"])
    assert detail.status_code == 200, detail.get_json()
    return detail.get_json()


def _manager(client, admin_headers):
    headers, name, _user_id = daily._create_user(
        client,
        admin_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["shipyard-outbound"],
    )
    return headers, name


def test_import_merges_multi_sheet_new_drafts_assignments_history_and_single_audit(
    client, auth_headers
):
    pair1 = daily._pair(client, auth_headers, "导入A")
    pair2 = daily._pair(client, auth_headers, "导入B")
    sheet1_headers = _headers()
    subset_headers = _headers(arrival="blank")
    row_a = {
        "工程号": "H-226-A",
        "分段号": "S-226-A",
        "托盘号": "P-226-A",
        "托盘名称": "托盘-226-A",
        "工单状态": "生产中",
        "申请人": "合成申请人",
        "部门": "合成部门",
        "配送地址": "合成配送地址",
        "联系人": None,
        "手机号": None,
        "需求时间": "上午 8-10 点",
        "配送资源1": "资源-导入A",
        "配送员1": "配送员-导入A",
        "配送资源2": "资源-导入B",
        "配送员2": "配送员-导入B",
        "确认人": None,
        "完成时间": datetime(2026, 12, 29, 10, 30, 0),
        "确认状态": None,
    }
    row_b = {
        "工程号": "H-226-B",
        "托盘号": "P-226-B",
        "托盘名称": "托盘-226-B",
        "联系人": "合成联系人B",
        "需求时间": None,
        "配送资源1": "资源-导入A",
        "配送员1": "配送员-导入A",
    }
    row_c = {
        "工程号": "H-226-C",
        "托盘号": "P-226-C",
        "需求时间": "下午",
        "确认状态": None,
    }
    content = _workbook_bytes(
        [
            ("Sheet1", sheet1_headers, [row_a, row_b]),
            (
                "管电",
                subset_headers,
                [
                    {
                        **row_a,
                        "__arrival__": "前置仓",
                        "配送资源1": None,
                        "配送员1": None,
                        "配送资源2": None,
                        "配送员2": None,
                    }
                ],
            ),
            (
                "铁舾",
                subset_headers,
                [
                    {**row_b, "__arrival__": "未到 宝应"},
                    {**row_c, "__arrival__": "前置仓"},
                    {},
                ],
            ),
        ]
    )
    result = _import_ok(client, auth_headers, content)
    assert result["warehouse_id"] == 1
    assert result["file_name"] == "B226-synthetic.xlsx"
    assert result["sheets_processed"] == ["Sheet1", "管电", "铁舾"]
    assert result["rows_read"] == 5
    assert result["merged_rows"] == 3
    assert result["created"] == 3
    assert result["updated"] == 0
    assert result["unchanged"] == 0
    assert result["locked_preserved"] == 0
    assert result["assignments_updated"] == 2
    assert result["warnings"] == []

    need_a = _need_by_ship(client, auth_headers, "H-226-A")
    assert need_a["application_status"] == "DRAFT"
    assert need_a["attempt_no"] == 0 and need_a["applications"] == []
    assert need_a["contact_name"] is None and need_a["contact_phone"] is None
    assert need_a["arrival_status"] == "前置仓"
    assert need_a["work_order_status"] == "生产中"
    assert need_a["created_by"] == "admin" and need_a["updated_by"] == "admin"
    assert datetime.fromisoformat(need_a["completed_at"]) == datetime(
        2026, 12, 29, 2, 30, tzinfo=timezone.utc
    )
    assert [
        (item["resource_id"], item["worker_id"], item["resource_name"], item["worker_name"])
        for item in need_a["assignments"]
    ] == [
        (pair1[0], pair1[1], "资源-导入A", "配送员-导入A"),
        (pair2[0], pair2[1], "资源-导入B", "配送员-导入B"),
    ]
    need_b = _need_by_ship(client, auth_headers, "H-226-B")
    assert need_b["arrival_status"] == "未到 宝应"
    assert need_b["contact_name"] == "合成联系人B"
    assert [item["resource_id"] for item in need_b["assignments"]] == [pair1[0]]
    need_c = _need_by_ship(client, auth_headers, "H-226-C")
    assert need_c["arrival_status"] == "前置仓"
    assert need_c["assignments"] == []

    events = daily._history(client, auth_headers, need_a["id"])
    assert [event["type"] for event in events] == ["CREATED"]
    assert events[0]["from_status"] is None and events[0]["to_status"] == "DRAFT"
    assert events[0]["changes"]["source"] == "import"
    assert events[0]["changes"]["ship_no"] == {"from": None, "to": "H-226-A"}
    assert len(events[0]["changes"]["assignments"]["to"]) == 2
    assert daily._history(client, auth_headers, need_b["id"])[0]["changes"]["source"] == "import"

    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 1
    audit = daily._sql_one(
        "SELECT action_type, details FROM audit_log WHERE action_type = %s",
        (service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED,),
    )
    details = audit[1]
    if isinstance(details, str):
        details = json.loads(details)
    assert details["warehouse_id"] == 1
    assert details["file_name"] == "B226-synthetic.xlsx"
    assert details["sheets"] == ["Sheet1", "管电", "铁舾"]
    assert details["rows_read"] == 5
    assert details["created"] == 3 and details["updated"] == 0
    assert details["unchanged"] == 0 and details["locked_preserved"] == 0
    assert details["assignments_updated"] == 2 and details["warnings"] == 0
    audit_text = json.dumps(details, ensure_ascii=False)
    assert "合成联系人B" not in audit_text
    assert "13800000000" not in audit_text


def test_import_conflicts_structural_errors_rollback_without_audit_or_rows(
    client, auth_headers
):
    dry = daily._pair(client, auth_headers, "冲突A")
    other = daily._pair(client, auth_headers, "冲突B")
    base = {
        "工程号": "H-226-CONFLICT",
        "托盘号": "P-226-CONFLICT",
        "需求时间": "上午",
        "部门": "部门甲",
        "配送资源1": "资源-冲突A",
        "配送员1": "配送员-冲突A",
    }
    conflict = _workbook_bytes(
        [
            ("Sheet1", _headers(), [base]),
            (
                "子表",
                _headers(arrival="blank"),
                [
                    {
                        **base,
                        "__arrival__": "前置仓",
                        "部门": "部门乙",
                    }
                ],
            ),
        ]
    )
    body = _import_error(_upload(client, auth_headers, conflict), code="conflict")
    assert body["details"]["sheet"] == "子表"
    assert body["details"]["row"] == 2
    assert body["details"]["field"] == "department"
    assert body["details"]["conflict_with"] == {"sheet": "Sheet1", "row": 2}
    assert _need_count() == 0
    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 0

    resource_conflict = _workbook_bytes(
        [
            ("Sheet1", _headers(), [base]),
            (
                "子表",
                _headers(arrival="blank"),
                [
                    {
                        **base,
                        "__arrival__": "前置仓",
                        "配送资源1": "资源-冲突B",
                        "配送员1": "配送员-冲突A",
                    }
                ],
            ),
        ]
    )
    body = _import_error(
        _upload(client, auth_headers, resource_conflict), code="conflict"
    )
    assert body["details"]["field"] == "配送资源1"
    assert _need_count() == 0
    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 0

    bad_cases = [
        (
            "unknown_column",
            ["工程号", "托盘号", "神秘列"],
            {"工程号": "H-U", "托盘号": "P-U", "神秘列": "x"},
        ),
        (
            "empty_header_with_data",
            ["工程号", None, "托盘号"],
            {"工程号": "H-E", "__arrival__": "x", "托盘号": "P-E"},
        ),
        (
            "ambiguous_arrival_status",
            ["工程号", "工单状态", None, None, "申请人", "托盘号"],
            {
                "工程号": "H-A",
                "工单状态": "工序",
                "__arrival__": "现场",
                "申请人": "申请人合成",
                "托盘号": "P-A",
            },
        ),
        (
            "required",
            ["工程号", "托盘号"],
            {"工程号": "H-M", "托盘号": None},
        ),
        (
            "too_long",
            ["工程号", "托盘号", "分段号"],
            {"工程号": "H-L", "托盘号": "P-L", "分段号": "x" * 256},
        ),
        (
            "invalid_timestamp",
            ["工程号", "托盘号", "完成时间"],
            {"工程号": "H-T", "托盘号": "P-T", "完成时间": "不是日期"},
        ),
    ]
    for expected_code, headers, row in bad_cases:
        content = _workbook_bytes([("Sheet1", headers, [row])])
        response = _upload(client, auth_headers, content)
        body = _import_error(response)
        assert body["details"]["code"] == expected_code, body
        assert _need_count() == 0
        assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 0

    invalid_zip = _upload(client, auth_headers, b"not a zip workbook")
    body = _import_error(invalid_zip)
    assert body["details"]["code"] == "xlsx_invalid"
    assert _need_count() == 0
    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 0

    header_only = _workbook_bytes([("Sheet1", _headers(), [])])
    body = _import_error(_upload(client, auth_headers, header_only))
    assert body["details"]["code"] == "no_data"

    from services.shipyard.errors import PreWarehouseDailyNeedImportValidationError

    with pytest.raises(PreWarehouseDailyNeedImportValidationError) as caught:
        service._import_cell_text(
            "a\x00b", sheet="Sheet1", row=2, field="pallet_name"
        )
    assert caught.value.details["details"]["code"] == "nul"
    assert _need_count() == 0
    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 0


def test_import_headerless_and_explicit_arrival_aliases(client, auth_headers):
    sheet1_headers = _headers(arrival="blank")
    sheet2_headers = _headers(arrival="现场状态")
    sheet3_headers = _headers(arrival="到货状态")
    content = _workbook_bytes(
        [
            (
                "空白表头",
                sheet1_headers,
                [
                    {
                        "工程号": "H-226-ARR-1",
                        "托盘号": "P-226-ARR-1",
                        "__arrival__": "前置仓",
                    }
                ],
            ),
            (
                "显式现场",
                sheet2_headers,
                [
                    {
                        "工程号": "H-226-ARR-2",
                        "托盘号": "P-226-ARR-2",
                        "现场状态": "未到 宝应",
                    }
                ],
            ),
            (
                "显式到货",
                sheet3_headers,
                [
                    {
                        "工程号": "H-226-ARR-3",
                        "托盘号": "P-226-ARR-3",
                        "到货状态": "已到货",
                    }
                ],
            ),
        ]
    )
    result = _import_ok(client, auth_headers, content)
    assert result["sheets_processed"] == ["空白表头", "显式现场", "显式到货"]
    assert result["created"] == 3
    assert _need_by_ship(client, auth_headers, "H-226-ARR-1")["arrival_status"] == "前置仓"
    assert _need_by_ship(client, auth_headers, "H-226-ARR-2")["arrival_status"] == "未到 宝应"
    assert _need_by_ship(client, auth_headers, "H-226-ARR-3")["arrival_status"] == "已到货"


def test_import_draft_rejected_reimport_idempotent_and_preserves_manual_values(
    client, auth_headers
):
    pair1 = daily._pair(client, auth_headers, "编辑1")
    pair2 = daily._pair(client, auth_headers, "编辑2")
    headers = _headers()
    base = {
        "工程号": "H-226-EDIT",
        "托盘号": "P-226-EDIT",
        "需求时间": "上午",
        "分段号": "S-OLD",
        "托盘名称": "旧名",
        "工单状态": "旧工序",
        "配送资源1": "资源-编辑1",
        "配送员1": "配送员-编辑1",
    }
    first = _import_ok(
        client, auth_headers, _workbook_bytes([("Sheet1", headers, [base])])
    )
    assert first["created"] == 1
    need = _need_by_ship(client, auth_headers, "H-226-EDIT")
    need_id = need["id"]
    assert [item["resource_id"] for item in need["assignments"]] == [pair1[0]]

    patched = client.patch(
        f"{daily.NEEDS}/{need_id}",
        json={
            "contact_name": "人工联系人",
            "contact_phone": "合成电话-0001",
        },
        headers=auth_headers,
    )
    assert patched.status_code == 200, patched.get_json()
    daily._assign_ok(client, auth_headers, need_id, [pair2])
    before_unchanged = daily._detail(client, auth_headers, need_id).get_json()

    no_assign = {
        k: v
        for k, v in base.items()
        if not k.startswith("配送资源") and not k.startswith("配送员")
    }
    unchanged = _import_ok(
        client, auth_headers, _workbook_bytes([("Sheet1", headers, [no_assign])])
    )
    assert unchanged["updated"] == 0 and unchanged["unchanged"] == 1
    assert unchanged["assignments_updated"] == 0 and unchanged["warnings"] == []
    after_unchanged = daily._detail(client, auth_headers, need_id).get_json()
    assert after_unchanged["contact_name"] == "人工联系人"
    assert after_unchanged["contact_phone"] == "合成电话-0001"
    assert [item["resource_id"] for item in after_unchanged["assignments"]] == [pair2[0]]
    assert after_unchanged["version"] == before_unchanged["version"]
    assert after_unchanged["application_status"] == "DRAFT"

    updated = _import_ok(
        client,
        auth_headers,
        _workbook_bytes(
            [
                (
                    "Sheet1",
                    headers,
                    [{**base, "分段号": "S-NEW"}],
                )
            ]
        ),
    )
    assert updated["created"] == 0 and updated["updated"] == 1
    assert updated["unchanged"] == 0 and updated["assignments_updated"] == 1
    edited = daily._detail(client, auth_headers, need_id).get_json()
    assert edited["section_no"] == "S-NEW"
    assert edited["contact_name"] == "人工联系人"
    assert edited["contact_phone"] == "合成电话-0001"
    assert [item["resource_id"] for item in edited["assignments"]] == [pair1[0]]
    assert edited["application_status"] == "DRAFT" and edited["attempt_no"] == 0
    events = daily._history(client, auth_headers, need_id)
    assert events[-2]["type"] == "UPDATED"
    assert events[-2]["changes"]["source"] == "import"
    assert events[-2]["changes"]["section_no"] == {"from": "S-OLD", "to": "S-NEW"}
    assert events[-1]["type"] == "ASSIGNMENTS_UPDATED"
    assert events[-1]["changes"]["source"] == "import"
    assert events[-1]["changes"]["to"][0]["resource_id"] == pair1[0]

    submitted = daily._submit(client, auth_headers, need_id)
    assert submitted.status_code == 200, submitted.get_json()
    manager, manager_name = _manager(client, auth_headers)
    rejected = daily._reject(client, manager, need_id, "请补充现场信息")
    assert rejected.status_code == 200, rejected.get_json()
    rejected_body = rejected.get_json()
    assert rejected_body["application_status"] == "REJECTED"
    assert rejected_body["attempt_no"] == 1
    old_application = rejected_body["applications"][0]
    assert old_application["status"] == "REJECTED"
    assert rejected_body["rejection_reason"] == "请补充现场信息"
    assert rejected_body["decided_by"] == manager_name
    assert daily._history(client, auth_headers, need_id)[-1]["type"] == "REJECTED"

    after_reject = _import_ok(
        client,
        auth_headers,
        _workbook_bytes(
            [
                (
                    "Sheet1",
                    headers,
                    [{**no_assign, "托盘名称": "驳回后更新"}],
                )
            ]
        ),
    )
    assert after_reject["updated"] == 1
    assert after_reject["unchanged"] == 0
    assert after_reject["assignments_updated"] == 0
    still_rejected = daily._detail(client, auth_headers, need_id).get_json()
    assert still_rejected["application_status"] == "REJECTED"
    assert still_rejected["attempt_no"] == 1
    assert still_rejected["pallet_name"] == "驳回后更新"
    assert still_rejected["contact_name"] == "人工联系人"
    assert still_rejected["rejection_reason"] == "请补充现场信息"
    assert still_rejected["decided_by"] == manager_name
    assert still_rejected["applications"] == rejected_body["applications"]
    assert [item["resource_id"] for item in still_rejected["assignments"]] == [pair1[0]]
    rejected_events = daily._history(client, auth_headers, need_id)
    assert rejected_events[-1]["type"] == "UPDATED"
    assert rejected_events[-1]["from_status"] == "REJECTED"
    assert rejected_events[-1]["to_status"] == "REJECTED"
    assert rejected_events[-1]["changes"]["source"] == "import"
    assert rejected_events[-1]["changes"]["pallet_name"] == {
        "from": "旧名",
        "to": "驳回后更新",
    }

    resubmitted = daily._submit(client, auth_headers, need_id)
    assert resubmitted.status_code == 200, resubmitted.get_json()
    resubmitted_body = resubmitted.get_json()
    assert resubmitted_body["application_status"] == "PENDING"
    assert resubmitted_body["attempt_no"] == 2
    assert [app["status"] for app in resubmitted_body["applications"]] == [
        "REJECTED",
        "PENDING",
    ]
    assert resubmitted_body["applications"][0]["rejection_reason"] == "请补充现场信息"
    assert [item["resource_id"] for item in resubmitted_body["assignments"]] == [pair1[0]]


def test_import_pending_approved_locks_content_and_resources_but_updates_site(
    client, auth_headers
):
    pair1 = daily._pair(client, auth_headers, "锁定1")
    pair2 = daily._pair(client, auth_headers, "锁定2")
    need = daily._new_need(
        client,
        auth_headers,
        ship_no="H-226-LOCK",
        pallet_no="P-226-LOCK",
        demand_window_text="上午",
        section_no="S-LOCK",
        pallet_name="锁定托盘",
        work_order_status="原工序",
        arrival_status="原现场",
        contact_name="原联系人",
        contact_phone="合成电话-0002",
    )
    need_id = need["id"]
    daily._assign_ok(client, auth_headers, need_id, [pair1])
    submitted = daily._submit(client, auth_headers, need_id)
    assert submitted.status_code == 200, submitted.get_json()
    pending = submitted.get_json()
    assert pending["attempt_no"] == 1 and pending["application_status"] == "PENDING"

    headers = _headers(arrival="blank")
    locked_diff = {
        "工程号": "H-226-LOCK",
        "托盘号": "P-226-LOCK",
        "需求时间": "上午",
        "联系人": "导入联系人",
        "工单状态": "导入工序",
        "__arrival__": "导入现场",
        "配送资源1": "资源-锁定2",
        "配送员1": "配送员-锁定2",
        "确认人": "现场确认人",
        "完成时间": datetime(2026, 12, 29, 11, 0, 0),
        "确认状态": "已确认",
    }
    result = _import_ok(
        client, auth_headers, _workbook_bytes([("Sheet1", headers, [locked_diff])])
    )
    assert result["created"] == 0 and result["updated"] == 1
    assert result["unchanged"] == 0 and result["assignments_updated"] == 0
    assert result["locked_preserved"] == 1
    warning_fields = {
        (warning["field"], warning["code"]) for warning in result["warnings"]
    }
    assert ("contact_name", "locked_preserved") in warning_fields
    assert ("assignments", "locked_preserved") in warning_fields
    assert "导入联系人" not in json.dumps(result["warnings"], ensure_ascii=False)
    assert "资源-锁定2" not in json.dumps(result["warnings"], ensure_ascii=False)

    locked = daily._detail(client, auth_headers, need_id).get_json()
    assert locked["application_status"] == "PENDING"
    assert locked["attempt_no"] == 1
    assert locked["contact_name"] == "原联系人"
    assert locked["contact_phone"] == "合成电话-0002"
    assert [item["resource_id"] for item in locked["assignments"]] == [pair1[0]]
    assert locked["work_order_status"] == "导入工序"
    assert locked["arrival_status"] == "导入现场"
    assert locked["confirmation_status"] == "已确认"
    assert locked["confirmed_by"] == "现场确认人"
    assert datetime.fromisoformat(locked["completed_at"]) == datetime(
        2026, 12, 29, 3, 0, tzinfo=timezone.utc
    )
    assert locked["applications"] == pending["applications"]
    assert locked["submitted_at"] == pending["submitted_at"]
    events = daily._history(client, auth_headers, need_id)
    assert events[-1]["type"] == "UPDATED"
    assert events[-1]["from_status"] == "PENDING"
    assert events[-1]["to_status"] == "PENDING"
    assert events[-1]["changes"]["source"] == "import"
    assert events[-1]["changes"]["work_order_status"] == {
        "from": "原工序",
        "to": "导入工序",
    }

    manager, _manager_name = _manager(client, auth_headers)
    approved = daily._approve(client, manager, need_id)
    assert approved.status_code == 200, approved.get_json()
    approved_body = approved.get_json()
    assert approved_body["application_status"] == "APPROVED"
    assert approved_body["attempt_no"] == 1

    approved_diff = {
        **locked_diff,
        "联系人": "再次导入",
        "配送资源1": "资源-锁定2",
        "配送员1": "配送员-锁定2",
        "工单状态": "批准后工序",
        "__arrival__": "批准后现场",
        "确认人": "批准确认人",
        "完成时间": datetime(2026, 12, 29, 12, 0, 0),
    }
    result = _import_ok(
        client,
        auth_headers,
        _workbook_bytes([("Sheet1", headers, [approved_diff])]),
    )
    assert result["updated"] == 1 and result["assignments_updated"] == 0
    assert result["locked_preserved"] == 1 and result["unchanged"] == 0
    final = daily._detail(client, auth_headers, need_id).get_json()
    assert final["application_status"] == "APPROVED"
    assert final["attempt_no"] == 1
    assert final["contact_name"] == "原联系人"
    assert final["contact_phone"] == "合成电话-0002"
    assert [item["resource_id"] for item in final["assignments"]] == [pair1[0]]
    assert final["applications"] == approved_body["applications"]
    assert final["work_order_status"] == "批准后工序"
    assert final["arrival_status"] == "批准后现场"
    assert final["confirmed_by"] == "批准确认人"
    final_events = daily._history(client, auth_headers, need_id)
    assert final_events[-1]["type"] == "UPDATED"
    assert final_events[-1]["from_status"] == "APPROVED"
    assert final_events[-1]["to_status"] == "APPROVED"
    assert final_events[-1]["changes"]["source"] == "import"
    assert sum(
        event["type"] == "ASSIGNMENTS_UPDATED" for event in final_events
    ) == 1

    minimal = {
        "工程号": "H-226-LOCK",
        "托盘号": "P-226-LOCK",
        "需求时间": "上午",
    }
    unchanged = _import_ok(
        client,
        auth_headers,
        _workbook_bytes([("Sheet1", headers, [minimal])]),
    )
    assert unchanged["updated"] == 0
    assert unchanged["unchanged"] == 1
    assert unchanged["locked_preserved"] == 0
    assert unchanged["warnings"] == []
    assert unchanged["assignments_updated"] == 0


def test_import_assignment_matching_warnings_and_more_than_three_pairs(
    client, auth_headers
):
    pairs = [daily._pair(client, auth_headers, f"匹配{n}") for n in range(1, 5)]
    daily._master_ok(
        client, auth_headers, "delivery-resources", "资源-停用", is_active=False
    )
    daily._master_ok(
        client, auth_headers, "delivery-workers", "配送员-停用", is_active=False
    )
    daily._master_ok(client, auth_headers, "delivery-resources", "资源-歧义")
    daily._master_ok(client, auth_headers, "delivery-resources", "资源-歧义")
    daily._master_ok(client, auth_headers, "delivery-workers", "配送员-歧义")
    headers = _headers(pairs=6)
    row_four = {
        "工程号": "H-226-RES4",
        "托盘号": "P-226-RES4",
    }
    row_four.update(
        {
            key: value
            for index, (resource_id, worker_id) in enumerate(pairs, start=1)
            for key, value in (
                (f"配送资源{index}", f"资源-匹配{index}"),
                (f"配送员{index}", f"配送员-匹配{index}"),
            )
        }
    )
    row_bad = {
        "工程号": "H-226-RESBAD",
        "托盘号": "P-226-RESBAD",
        "配送资源1": "资源-匹配1",
        "配送员1": "配送员-匹配1",
        "配送资源2": "资源-未知",
        "配送员2": "配送员-匹配1",
        "配送资源3": "资源-匹配2",
        "配送员3": None,
        "配送资源4": "资源-停用",
        "配送员4": "配送员-匹配1",
        "配送资源5": "资源-歧义",
        "配送员5": "配送员-歧义",
        "配送资源6": "资源-匹配1",
        "配送员6": "配送员-匹配1",
    }
    row_preserve = {
        "工程号": "H-226-RESPRESERVE",
        "托盘号": "P-226-RESPRESERVE",
        "配送资源1": "资源-未知",
        "配送员1": "配送员-未知",
    }
    row_one_side = {
        "工程号": "H-226-RESONE",
        "托盘号": "P-226-RESONE",
        "配送资源1": "资源-匹配1",
        "配送员1": None,
    }
    content = _workbook_bytes(
        [
            (
                "Sheet1",
                headers,
                [row_four, row_bad, row_preserve, row_one_side],
            )
        ]
    )
    result = _import_ok(client, auth_headers, content)
    assert result["created"] == 4
    assert result["assignments_updated"] == 2
    assert result["warnings"]
    codes = {warning["code"] for warning in result["warnings"]}
    assert {
        "assignment_unknown",
        "assignment_incomplete",
        "assignment_inactive",
        "assignment_ambiguous",
        "assignment_duplicate",
        "assignments_preserved",
    } <= codes
    warning_text = json.dumps(result["warnings"], ensure_ascii=False)
    for forbidden in (
        "资源-未知",
        "配送员-未知",
        "资源-停用",
        "配送员-停用",
        "资源-歧义",
        "配送员-歧义",
        "资源-匹配1",
        "配送员-匹配1",
    ):
        assert forbidden not in warning_text
    for warning in result["warnings"]:
        assert set(warning) == {"sheet", "row", "field", "code", "message"}
        assert warning["sheet"] and warning["row"] >= 2
        assert warning["message"]

    four = _need_by_ship(client, auth_headers, "H-226-RES4")
    assert four["application_status"] == "DRAFT" and four["attempt_no"] == 0
    assert [item["resource_id"] for item in four["assignments"]] == [
        pair[0] for pair in pairs
    ]
    assert [item["worker_id"] for item in four["assignments"]] == [
        pair[1] for pair in pairs
    ]
    bad = _need_by_ship(client, auth_headers, "H-226-RESBAD")
    assert [(item["resource_id"], item["worker_id"]) for item in bad["assignments"]] == [
        pairs[0]
    ]
    preserve = _need_by_ship(client, auth_headers, "H-226-RESPRESERVE")
    assert preserve["assignments"] == []
    one_side = _need_by_ship(client, auth_headers, "H-226-RESONE")
    assert one_side["assignments"] == []
    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 1
    audit = daily._sql_one(
        "SELECT details FROM audit_log WHERE action_type = %s",
        (service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED,),
    )[0]
    if isinstance(audit, str):
        audit = json.loads(audit)
    assert audit["warnings"] == len(result["warnings"])
    assert audit["assignments_updated"] == 2


def test_list_includes_batch_assignments_for_all_statuses_and_keeps_filters(
    client, auth_headers
):
    live = daily._pair(client, auth_headers, "列表当前")
    locked = daily._pair(client, auth_headers, "列表快照")
    rejected_pair = daily._pair(client, auth_headers, "列表驳回")

    draft = daily._new_need(
        client, auth_headers, ship_no="H-226-L-DRAFT", pallet_no="P-L-DRAFT"
    )
    daily._assign_ok(client, auth_headers, draft["id"], [live, locked])
    empty = daily._new_need(
        client, auth_headers, ship_no="H-226-L-EMPTY", pallet_no="P-L-EMPTY"
    )

    approved_need = daily._new_need(
        client, auth_headers, ship_no="H-226-L-APPROVED", pallet_no="P-L-APPROVED"
    )
    daily._assign_ok(client, auth_headers, approved_need["id"], [locked])
    assert daily._submit(client, auth_headers, approved_need["id"]).status_code == 200
    pending_need = daily._new_need(
        client, auth_headers, ship_no="H-226-L-PENDING", pallet_no="P-L-PENDING"
    )
    daily._assign_ok(client, auth_headers, pending_need["id"], [locked])
    assert daily._submit(client, auth_headers, pending_need["id"]).status_code == 200
    manager, _manager_name = _manager(client, auth_headers)
    assert daily._approve(client, manager, approved_need["id"]).status_code == 200

    rejected_need = daily._new_need(
        client, auth_headers, ship_no="H-226-L-REJECTED", pallet_no="P-L-REJECTED"
    )
    daily._assign_ok(client, auth_headers, rejected_need["id"], [rejected_pair])
    assert daily._submit(client, auth_headers, rejected_need["id"]).status_code == 200
    assert daily._reject(client, manager, rejected_need["id"], "列表驳回原因").status_code == 200

    rename_live = client.patch(
        f"{daily.BASE}/delivery-resources/{live[0]}",
        json={"name": "资源-列表当前-新"},
        headers=auth_headers,
    )
    assert rename_live.status_code == 200
    rename_locked_res = client.patch(
        f"{daily.BASE}/delivery-resources/{locked[0]}",
        json={"name": "资源-列表快照-新"},
        headers=auth_headers,
    )
    assert rename_locked_res.status_code == 200
    rename_locked_worker = client.patch(
        f"{daily.BASE}/delivery-workers/{locked[1]}",
        json={"name": "配送员-列表快照-新"},
        headers=auth_headers,
    )
    assert rename_locked_worker.status_code == 200
    rename_rejected = client.patch(
        f"{daily.BASE}/delivery-resources/{rejected_pair[0]}",
        json={"name": "资源-列表驳回-新"},
        headers=auth_headers,
    )
    assert rename_rejected.status_code == 200

    response = client.get(
        daily.NEEDS,
        query_string={"warehouse_id": 1, "limit": 200},
        headers=auth_headers,
    )
    assert response.status_code == 200, response.get_json()
    body = response.get_json()
    assert body["total"] == 5
    by_ship = {item["ship_no"]: item for item in body["items"]}
    assert set(by_ship) == {
        "H-226-L-DRAFT",
        "H-226-L-EMPTY",
        "H-226-L-APPROVED",
        "H-226-L-PENDING",
        "H-226-L-REJECTED",
    }
    for item in body["items"]:
        assert "assignments" in item
        assert "applications" not in item
    draft_assignments = by_ship["H-226-L-DRAFT"]["assignments"]
    assert [item["resource_id"] for item in draft_assignments] == [
        live[0],
        locked[0],
    ]
    assert [item["worker_id"] for item in draft_assignments] == [
        live[1],
        locked[1],
    ]
    assert draft_assignments[0]["resource_name"] == "资源-列表当前-新"
    assert draft_assignments[1]["resource_name"] == "资源-列表快照-新"
    assert by_ship["H-226-L-EMPTY"]["assignments"] == []
    rejected_assignments = by_ship["H-226-L-REJECTED"]["assignments"]
    assert rejected_assignments == [
        {
            "resource_id": rejected_pair[0],
            "worker_id": rejected_pair[1],
            "resource_name": "资源-列表驳回-新",
            "worker_name": "配送员-列表驳回",
        }
    ]
    for ship_no in ("H-226-L-PENDING", "H-226-L-APPROVED"):
        assignments = by_ship[ship_no]["assignments"]
        assert assignments == [
            {
                "resource_id": locked[0],
                "worker_id": locked[1],
                "resource_name": "资源-列表快照",
                "worker_name": "配送员-列表快照",
            }
        ]
    detail = daily._detail(client, auth_headers, pending_need["id"]).get_json()
    assert detail["assignments"] == by_ship["H-226-L-PENDING"]["assignments"]
    approved_detail = daily._detail(client, auth_headers, approved_need["id"]).get_json()
    assert approved_detail["assignments"] == by_ship["H-226-L-APPROVED"]["assignments"]
    assert empty["id"] in {item["id"] for item in body["items"]}

    filtered = client.get(
        daily.NEEDS,
        query_string={"warehouse_id": 1, "application_status": "PENDING"},
        headers=auth_headers,
    )
    assert filtered.status_code == 200
    filtered_body = filtered.get_json()
    assert filtered_body["total"] == 1
    assert filtered_body["items"][0]["ship_no"] == "H-226-L-PENDING"
    assert filtered_body["items"][0]["assignments"] == by_ship["H-226-L-PENDING"]["assignments"]
    by_ship_no = client.get(
        daily.NEEDS,
        query_string={"warehouse_id": 1, "ship_no": "H-226-L-DRAFT"},
        headers=auth_headers,
    )
    assert by_ship_no.status_code == 200
    assert by_ship_no.get_json()["total"] == 1
    assert by_ship_no.get_json()["items"][0]["assignments"] == draft_assignments
    searched = client.get(
        daily.NEEDS,
        query_string={"warehouse_id": 1, "q": "L-REJECTED"},
        headers=auth_headers,
    )
    assert searched.status_code == 200
    assert searched.get_json()["total"] == 1
    assert searched.get_json()["items"][0]["assignments"] == rejected_assignments
    page = client.get(
        daily.NEEDS,
        query_string={"warehouse_id": 1, "limit": 2, "offset": 0},
        headers=auth_headers,
    )
    assert page.status_code == 200
    page_body = page.get_json()
    assert page_body["total"] == 5 and len(page_body["items"]) == 2
    for item in page_body["items"]:
        assert "assignments" in item


def test_import_permissions_upload_errors_and_sheet_selection(
    client, auth_headers, monkeypatch
):
    valid = _workbook_bytes(
        [
            (
                "Sheet1",
                _headers(),
                [
                    {
                        "工程号": "H-226-PERM",
                        "托盘号": "P-226-PERM",
                    }
                ],
            ),
            (
                "未知表",
                ["工程号", "托盘号", "神秘列"],
                [{"工程号": "H-X", "托盘号": "P-X", "神秘列": "x"}],
            ),
        ]
    )
    viewer, _viewer_name, _ = daily._create_user(
        client, auth_headers, role="VIEWER", page_keys=["shipyard-outbound"]
    )
    receiver, _receiver_name, _ = daily._create_user(
        client, auth_headers, role="RECEIVER", page_keys=["shipyard-outbound"]
    )
    no_page, _no_page_name, _ = daily._create_user(
        client, auth_headers, role="OUTBOUND", page_keys=[]
    )
    wrong_page, _wrong_page_name, _ = daily._create_user(
        client, auth_headers, role="OUTBOUND", page_keys=["inbound"]
    )
    wrong_wh, _wrong_wh_name, _ = daily._create_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=(2,),
    )
    outbound, outbound_name, _ = daily._create_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
    )
    for denied in (viewer, receiver):
        body = daily._expect(_upload(client, denied, valid), 403)
        assert body["error"] == "role_forbidden"
    for denied in (no_page, wrong_page):
        body = daily._expect(_upload(client, denied, valid), 403)
        assert body["error"] == "Permission denied"
        assert body["page_key"] == "shipyard-outbound"
    body = daily._expect(_upload(client, wrong_wh, valid), 403)
    assert body["error"] == "Access denied for this warehouse"
    assert _need_count() == 0

    client._cookies.clear()
    assert _upload(client, {}, valid).status_code == 401

    body = daily._expect(
        client.post(IMPORT, json={"warehouse_id": 1}, headers=auth_headers), 415
    )
    assert body["error"] == "unsupported_media_type"
    body = daily._expect(
        _upload(client, auth_headers, valid, filename="bad.xls"), 415
    )
    assert body["error"] == "unsupported_file_type"
    body = daily._expect(_upload(client, auth_headers, None), 400)
    assert body["error"] == "file_required"
    for bad_wh in ("abc", "0", "-1", "2147483648", None):
        response = _upload(client, auth_headers, valid, warehouse_id=bad_wh)
        body = _import_error(response, code="invalid_warehouse_id")
        assert body["details"]["field"] == "warehouse_id"
    response = _upload(client, auth_headers, b"")
    body = _import_error(response, code="empty_file")
    assert body["details"]["field"] == "file"

    def too_large(*args, **kwargs):
        raise daily_routes.UploadTooLargeError("上传文件超过大小限制")

    with monkeypatch.context() as patch:
        patch.setattr(daily_routes, "read_upload_bytes", too_large)
        response = _upload(client, auth_headers, valid)
        assert response.status_code == 413
        assert response.get_json()["error"] == "file_too_large"

    body = _import_error(_upload(client, auth_headers, b"not a zip"))
    assert body["details"]["code"] == "xlsx_invalid"
    response = _upload(
        client,
        auth_headers,
        valid,
        warehouse_id="2147483647",
        sheet_names=["Sheet1"],
    )
    assert response.status_code == 404
    assert response.get_json()["error"] == "prewarehouse_daily_need_not_found"

    bad_sheet_name = _upload(
        client, auth_headers, valid, sheet_names="[broken"
    )
    body = _import_error(bad_sheet_name, code="invalid_sheet_names")
    assert body["details"]["field"] == "sheet_names"
    missing_sheet = _upload(
        client, auth_headers, valid, sheet_names=["不存在"]
    )
    body = _import_error(missing_sheet, code="sheet_not_found")
    assert body["details"]["sheet"] == "不存在"

    selected = _import_ok(
        client,
        outbound,
        valid,
        sheet_names=["Sheet1"],
        extra={"unknown_form_field": "ignored"},
    )
    assert selected["sheets_processed"] == ["Sheet1"]
    assert selected["created"] == 1
    need = _need_by_ship(client, outbound, "H-226-PERM")
    assert need["created_by"] == outbound_name


def test_import_audit_and_history_failure_rolls_back_all_rows(
    client, auth_headers, monkeypatch
):
    content = _workbook_bytes(
        [
            (
                "Sheet1",
                _headers(),
                [
                    {"工程号": "H-226-ROLLBACK-1", "托盘号": "P-226-ROLLBACK-1"},
                    {"工程号": "H-226-ROLLBACK-2", "托盘号": "P-226-ROLLBACK-2"},
                ],
            )
        ]
    )

    def fail_audit(*args, **kwargs):
        raise RuntimeError("B226 synthetic audit failure")

    with monkeypatch.context() as patch:
        patch.setattr(service, "write_audit_log", fail_audit)
        with pytest.raises(RuntimeError, match="B226 synthetic audit failure"):
            _upload(client, auth_headers, content)
    assert _need_count() == 0
    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 0

    def fail_history(*args, **kwargs):
        raise RuntimeError("B226 synthetic history failure")

    with monkeypatch.context() as patch:
        patch.setattr(service, "_append_history", fail_history)
        with pytest.raises(RuntimeError, match="B226 synthetic history failure"):
            _upload(client, auth_headers, content)
    assert _need_count() == 0
    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 0


def test_import_real_shape_58_25_15_synthetic_without_inventory_effect(
    client, auth_headers
):
    pair1 = daily._pair(client, auth_headers, "样本1")
    pair2 = daily._pair(client, auth_headers, "样本2")
    sheet1_headers = _headers()
    subset_headers = _headers(arrival="blank")

    def base_row(index: int, *, for_subset: bool = False) -> dict:
        data = {
            "工程号": f"H-226-R{index:03d}",
            "分段号": f"S-226-R{index:03d}",
            "托盘号": f"P-226-R{index:03d}",
            "托盘名称": f"合成托盘-{index:03d}",
            "工单状态": "合成工序" if index % 3 else None,
            "申请人": "合成申请人" if index % 6 == 0 else None,
            "部门": "合成部门",
            "配送地址": "合成配送地址",
            "联系人": f"合成联系人{index:03d}" if index % 4 == 0 else None,
            "手机号": f"合成电话{index:03d}" if index % 4 == 0 else None,
            "需求时间": "上午" if index % 2 == 0 else "下午",
            "确认人": None,
            "完成时间": (
                datetime(2026, 12, 29, 8, index % 60, 0)
                if index % 5 == 0
                else None
            ),
            "确认状态": None,
        }
        if not for_subset and index % 5 == 0:
            pair = pair1 if index % 10 == 0 else pair2
            label = "样本1" if pair is pair1 else "样本2"
            data["配送资源1"] = f"资源-{label}"
            data["配送员1"] = f"配送员-{label}"
        return data

    sheet1_rows = [base_row(index) for index in range(58)]
    subset_a = []
    for index in range(0, 25):
        row = base_row(index, for_subset=True)
        row["__arrival__"] = "前置仓" if index % 2 == 0 else "未到 宝应"
        subset_a.append(row)
    subset_b = []
    for index in range(25, 40):
        row = base_row(index, for_subset=True)
        row["__arrival__"] = "前置仓" if index % 2 == 0 else "未到 宝应"
        subset_b.append(row)
    subset_b.append({})
    content = _workbook_bytes(
        [
            ("Sheet1", sheet1_headers, sheet1_rows),
            ("管电", subset_headers, subset_a),
            ("铁舾", subset_headers, subset_b),
        ]
    )
    watched_tables = (
        "inventory",
        "shipyard_stock_ledger",
        "shipyard_cargo_tickets",
        "shipyard_prewarehouse_outbound_orders",
        "shipyard_prewarehouse_stock_moves",
    )
    before = {
        table: daily._sql_one(f"SELECT count(*) FROM {table}")[0]
        for table in watched_tables
    }
    expected_assignments = sum(1 for index in range(58) if index % 5 == 0)
    result = _import_ok(client, auth_headers, content)
    assert result["sheets_processed"] == ["Sheet1", "管电", "铁舾"]
    assert result["rows_read"] == 98
    assert result["merged_rows"] == 58
    assert result["created"] == 58
    assert result["updated"] == 0
    assert result["unchanged"] == 0
    assert result["locked_preserved"] == 0
    assert result["assignments_updated"] == expected_assignments
    assert result["warnings"] == []
    assert _need_count() == 58
    assert daily._sql_one(
        "SELECT count(*) FROM shipyard_prewarehouse_daily_needs "
        "WHERE application_status = 'DRAFT' AND attempt_no = 0"
    )[0] == 58
    row0 = _need_by_ship(client, auth_headers, "H-226-R000")
    assert row0["arrival_status"] == "前置仓"
    assert row0["contact_name"] == "合成联系人000"
    assert [item["resource_id"] for item in row0["assignments"]] == [pair1[0]]
    row25 = _need_by_ship(client, auth_headers, "H-226-R025")
    assert row25["arrival_status"] == "未到 宝应"
    assert [item["resource_id"] for item in row25["assignments"]] == [pair2[0]]
    row40 = _need_by_ship(client, auth_headers, "H-226-R040")
    assert row40["arrival_status"] is None
    assert row40["contact_name"] == "合成联系人040"
    assert [item["resource_id"] for item in row40["assignments"]] == [pair1[0]]
    row41 = _need_by_ship(client, auth_headers, "H-226-R041")
    assert row41["assignments"] == []
    after = {
        table: daily._sql_one(f"SELECT count(*) FROM {table}")[0]
        for table in watched_tables
    }
    assert after == before
    assert _audit_count(service.ACTION_SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED) == 1
    listed = client.get(
        daily.NEEDS,
        query_string={"warehouse_id": 1, "limit": 200},
        headers=auth_headers,
    ).get_json()
    assert listed["total"] == 58
    assert all("assignments" in item for item in listed["items"])


def test_import_default_ignores_hidden_sheet_until_explicitly_named(
    client, auth_headers
):
    def base_row(index: int) -> dict:
        return {
            "工程号": f"H-229-{index:03d}",
            "分段号": f"S-229-{index:03d}",
            "托盘号": f"P-229-{index:03d}",
            "托盘名称": f"合成托盘-229-{index:03d}",
            "工单状态": "合成工序",
            "部门": "合成部门",
            "配送地址": "合成配送地址",
            "联系人": (
                f"合成联系人{index:03d}" if index % 4 == 0 else None
            ),
            "手机号": (
                f"合成电话{index:03d}" if index % 4 == 0 else None
            ),
            "需求时间": "上午" if index % 2 == 0 else "下午",
            "确认人": None,
            "完成时间": None,
            "确认状态": None,
        }

    visible_a = [
        {**base_row(index), "__arrival__": "前置仓"}
        for index in range(25)
    ]
    visible_b = [
        {**base_row(index), "__arrival__": "未到 宝应"}
        for index in range(25, 40)
    ]
    hidden_rows = [base_row(index) for index in range(58)]
    content = _workbook_bytes(
        [
            ("Sheet1", _headers(), hidden_rows, "hidden"),
            ("管电", _headers(arrival="blank"), visible_a),
            ("铁舾", _headers(arrival="blank"), visible_b),
            (
                "坏隐藏",
                ["工程号", "托盘号", "神秘列"],
                [
                    {
                        "工程号": "H-BAD-HIDDEN",
                        "托盘号": "P-BAD-HIDDEN",
                        "神秘列": "x",
                    }
                ],
                "veryHidden",
            ),
        ]
    )
    default = _import_ok(client, auth_headers, content)
    assert default["sheets_processed"] == ["管电", "铁舾"]
    assert default["rows_read"] == 40
    assert default["merged_rows"] == 40
    assert default["created"] == 40
    assert default["updated"] == 0
    assert default["unchanged"] == 0
    assert default["assignments_updated"] == 0
    assert default["warnings"] == []
    assert _need_count() == 40
    assert daily._sql_one(
        "SELECT count(*) FROM shipyard_prewarehouse_daily_needs "
        "WHERE ship_no LIKE 'H-229-%'"
    )[0] == 40

    explicit = _import_ok(
        client,
        auth_headers,
        content,
        sheet_names=["Sheet1", "管电", "铁舾"],
    )
    assert explicit["sheets_processed"] == ["Sheet1", "管电", "铁舾"]
    assert explicit["rows_read"] == 98
    assert explicit["merged_rows"] == 58
    assert explicit["created"] == 18
    assert explicit["updated"] == 0
    assert explicit["unchanged"] == 40
    assert explicit["locked_preserved"] == 0
    assert explicit["assignments_updated"] == 0
    assert explicit["warnings"] == []
    assert _need_count() == 58
    visible_first = _need_by_ship(client, auth_headers, "H-229-000")
    assert visible_first["arrival_status"] == "前置仓"
    assert visible_first["contact_name"] == "合成联系人000"
    hidden_only = _need_by_ship(client, auth_headers, "H-229-057")
    assert hidden_only["arrival_status"] is None
    assert hidden_only["contact_name"] is None

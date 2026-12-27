"""Baidu Table OCR V2 adapter for B177 sanitized outbound-dispatch copies.

Only the explicitly uploaded OCR copy is ever sent here. Credentials come from
the separate ``SHIPYARD_TABLE_OCR_*`` settings and are never included in
errors, audit records or persisted recognition results.
"""

from __future__ import annotations

import base64
import os
from typing import Any

import requests

from services.shipyard.errors import OcrProviderError, OcrUnavailableError


BAIDU_TABLE_OCR_URL = "https://aip.baidubce.com/rest/2.0/ocr/v1/table"
BAIDU_TABLE_OCR_TOKEN_URL = "https://aip.baidubce.com/oauth/2.0/token"
_DISABLED_PROVIDERS = frozenset(
    {"", "disabled", "disable", "off", "none", "unconfigured"}
)


def _env(*names: str, default: str = "") -> str:
    for name in names:
        value = (os.getenv(name) or "").strip()
        if value:
            return value
    return default


def table_ocr_provider_name() -> str:
    """Return a bounded, non-secret provider label for attempt records."""

    provider = (os.getenv("SHIPYARD_TABLE_OCR_PROVIDER") or "baidu").strip().casefold()
    if not provider:
        return "disabled"
    return provider[:64]


def table_ocr_unavailable_reason() -> str | None:
    """Explain why a live explicit recognition request cannot run, if at all."""

    enabled = _env("SHIPYARD_TABLE_OCR_ENABLED", default="true").casefold()
    if enabled in {"0", "false", "no", "off"}:
        return "OCR_PROVIDER_DISABLED"
    provider = table_ocr_provider_name()
    if provider in _DISABLED_PROVIDERS:
        return "OCR_PROVIDER_DISABLED"
    if provider != "baidu":
        return "OCR_PROVIDER_UNSUPPORTED"
    api_key = _env(
        "SHIPYARD_TABLE_OCR_API_KEY",
        "SHIPYARD_TABLE_OCR_AK",
        "SHIPYARD_TABLE_OCR_CLIENT_ID",
    )
    secret_key = _env(
        "SHIPYARD_TABLE_OCR_SECRET_KEY",
        "SHIPYARD_TABLE_OCR_SK",
        "SHIPYARD_TABLE_OCR_CLIENT_SECRET",
    )
    if not api_key or not secret_key:
        return "OCR_PROVIDER_NOT_CONFIGURED"
    return None


def _timeout(name: str, default: float) -> float:
    try:
        value = float(_env(name, default=str(default)))
    except (TypeError, ValueError):
        return default
    if not (value > 0):
        return default
    return min(value, 120.0)


def _json_object(response: requests.Response, *, stage: str) -> dict[str, Any]:
    try:
        payload = response.json()
    except ValueError as exc:
        raise OcrProviderError(
            "表格识别服务返回了无法解析的结果",
            {"reason": "OCR_INVALID_RESPONSE", "stage": stage},
        ) from exc
    if not isinstance(payload, dict):
        raise OcrProviderError(
            "表格识别服务返回了无法解析的结果",
            {"reason": "OCR_INVALID_RESPONSE", "stage": stage},
        )
    return payload


def _access_token(*, api_key: str, secret_key: str) -> str:
    try:
        response = requests.post(
            BAIDU_TABLE_OCR_TOKEN_URL,
            params={
                "grant_type": "client_credentials",
                "client_id": api_key,
                "client_secret": secret_key,
            },
            headers={"Accept": "application/json"},
            timeout=_timeout("SHIPYARD_TABLE_OCR_TOKEN_TIMEOUT_S", 10.0),
        )  # nosec B113 - timeout is set above
    except requests.Timeout as exc:
        raise OcrProviderError(
            "表格识别鉴权超时，请稍后重试",
            {"reason": "OCR_TOKEN_TIMEOUT"},
        ) from exc
    except requests.RequestException as exc:
        raise OcrProviderError(
            "表格识别鉴权网络异常，请稍后重试",
            {"reason": "OCR_TOKEN_NETWORK_ERROR"},
        ) from exc
    if response.status_code != 200:
        raise OcrProviderError(
            "表格识别鉴权失败，请稍后重试",
            {
                "reason": "OCR_TOKEN_REJECTED",
                "provider_status": int(response.status_code),
            },
        )
    payload = _json_object(response, stage="token")
    token = payload.get("access_token")
    if not isinstance(token, str) or not token.strip():
        provider_code = payload.get("error")
        details: dict[str, Any] = {"reason": "OCR_TOKEN_REJECTED"}
        if isinstance(provider_code, str) and provider_code.strip():
            details["provider_error_code"] = provider_code.strip()[:80]
        raise OcrProviderError("表格识别鉴权失败，请稍后重试", details)
    return token.strip()


def recognize_table_image(content: bytes) -> dict[str, Any]:
    """Perform exactly one explicit Baidu Table OCR V2 request."""

    unavailable = table_ocr_unavailable_reason()
    if unavailable is not None:
        raise OcrUnavailableError(
            "表格 OCR 未配置或已关闭，请先人工录入草稿",
            {"reason": unavailable},
        )
    api_key = _env(
        "SHIPYARD_TABLE_OCR_API_KEY",
        "SHIPYARD_TABLE_OCR_AK",
        "SHIPYARD_TABLE_OCR_CLIENT_ID",
    )
    secret_key = _env(
        "SHIPYARD_TABLE_OCR_SECRET_KEY",
        "SHIPYARD_TABLE_OCR_SK",
        "SHIPYARD_TABLE_OCR_CLIENT_SECRET",
    )
    token = _access_token(api_key=api_key, secret_key=secret_key)
    try:
        response = requests.post(
            BAIDU_TABLE_OCR_URL,
            params={"access_token": token},
            data={
                "image": base64.b64encode(content).decode("ascii"),
                "cell_contents": "false",
            },
            headers={
                "Accept": "application/json",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            timeout=_timeout("SHIPYARD_TABLE_OCR_TIMEOUT_S", 20.0),
        )  # nosec B113 - timeout is set above
    except requests.Timeout as exc:
        raise OcrProviderError(
            "表格识别超时，请稍后再次点击识别",
            {"reason": "OCR_TIMEOUT"},
        ) from exc
    except requests.RequestException as exc:
        raise OcrProviderError(
            "表格识别网络异常，请稍后再次点击识别",
            {"reason": "OCR_NETWORK_ERROR"},
        ) from exc
    if response.status_code != 200:
        raise OcrProviderError(
            "表格识别服务暂时不可用，请稍后再次点击识别",
            {
                "reason": "OCR_PROVIDER_REJECTED",
                "provider_status": int(response.status_code),
            },
        )
    payload = _json_object(response, stage="recognize")
    error_code = payload.get("error_code")
    error_msg = payload.get("error_msg")
    if error_code not in (None, 0, "0", "") or error_msg:
        details: dict[str, Any] = {"reason": "OCR_PROVIDER_REJECTED"}
        if isinstance(error_code, (int, str)) and str(error_code):
            details["provider_error_code"] = str(error_code)[:80]
        raise OcrProviderError(
            "表格识别服务未返回可用结果，请稍后再次点击识别",
            details,
        )
    return payload

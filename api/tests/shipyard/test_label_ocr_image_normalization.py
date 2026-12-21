"""B129: OCR input image normalization with a mocked Baidu provider."""

from __future__ import annotations

import base64
import io
import random
from urllib.parse import urlencode

import pytest
from PIL import Image

from services.shipyard import label_ocr
from services.shipyard.errors import OcrProviderError


def _jpeg_from_image(image, *, quality=95, exif=None):
    buffer = io.BytesIO()
    kwargs = {"format": "JPEG", "quality": quality}
    if exif is not None:
        kwargs["exif"] = exif
    image.save(buffer, **kwargs)
    return buffer.getvalue()


def _solid_jpeg(width, height, color=(210, 210, 210)):
    return _jpeg_from_image(Image.new("RGB", (width, height), color))


def _noise_jpeg(width, height, *, quality=95):
    pixels = random.Random(0).randbytes(width * height * 3)
    image = Image.frombytes("RGB", (width, height), pixels)
    return _jpeg_from_image(image, quality=quality)


def _install_fake_baidu(monkeypatch, words):
    calls = []

    class Response:
        def __init__(self, status_code, payload):
            self.status_code = status_code
            self._payload = payload

        def json(self):
            return self._payload

    def fake_post(url, **kwargs):
        calls.append((url, kwargs))
        if url == label_ocr.BAIDU_OAUTH_URL:
            return Response(200, {"access_token": "test-token", "expires_in": 3600})
        return Response(
            200,
            {"words_result": [{"words": word} for word in words]},
        )

    monkeypatch.setenv("BAIDU_OCR_API_KEY", "test-key")
    monkeypatch.setenv("BAIDU_OCR_SECRET_KEY", "test-secret")
    monkeypatch.setattr(label_ocr.requests, "post", fake_post)
    return calls


@pytest.fixture(autouse=True)
def _clear_token_cache():
    label_ocr._TOKEN_CACHE.clear()
    yield
    label_ocr._TOKEN_CACHE.clear()


def test_large_high_pixel_image_is_scaled_before_provider_call(monkeypatch):
    source = _noise_jpeg(3000, 2000)
    original = bytes(source)
    assert len(source) > label_ocr.OCR_MAX_ENCODED_BYTES
    calls = _install_fake_baidu(
        monkeypatch,
        ["物料编码：MAT-001", "品名：船用支架", "托盘后缀：1-2"],
    )

    result = label_ocr.recognize_label_image(source)

    assert source == original
    sent_form = calls[1][1]["data"]
    assert len(urlencode(sent_form).encode("ascii")) <= label_ocr.OCR_MAX_ENCODED_BYTES
    sent = base64.b64decode(sent_form["image"])
    assert sent != source
    with Image.open(io.BytesIO(sent)) as sent_image:
        assert sent_image.format == "JPEG"
        assert sent_image.mode == "RGB"
        assert max(sent_image.size) <= label_ocr.OCR_MAX_LONG_EDGE
        assert min(sent_image.size) >= label_ocr.OCR_MIN_SHORT_EDGE
    assert result.fields == {
        "material_code": "MAT-001",
        "item_name": "船用支架",
        "tag_suffix": "1-2",
    }


def test_exif_orientation_is_corrected_before_provider_call(monkeypatch):
    exif = Image.Exif()
    exif[0x0112] = 6
    source = _jpeg_from_image(
        Image.new("RGB", (300, 120), (200, 30, 30)),
        exif=exif,
    )
    calls = _install_fake_baidu(monkeypatch, ["物料编码：MAT-001"])

    label_ocr.recognize_label_image(source)

    sent = base64.b64decode(calls[1][1]["data"]["image"])
    with Image.open(io.BytesIO(sent)) as sent_image:
        assert sent_image.size == (120, 300)


def test_transparent_png_is_flattened_onto_white(monkeypatch):
    image = Image.new("RGBA", (80, 60), (255, 0, 0, 0))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    calls = _install_fake_baidu(monkeypatch, ["物料编码：MAT-001"])

    label_ocr.recognize_label_image(buffer.getvalue())

    sent = base64.b64decode(calls[1][1]["data"]["image"])
    with Image.open(io.BytesIO(sent)) as sent_image:
        assert sent_image.mode == "RGB"
        assert min(sent_image.getpixel((40, 30))) >= 245


@pytest.mark.parametrize(
    "content",
    [
        b"",
        b"not-an-image",
        _solid_jpeg(14, 100),
        _solid_jpeg(100, 14),
    ],
)
def test_invalid_or_too_small_image_fails_without_ocr_request(monkeypatch, content):
    calls = _install_fake_baidu(monkeypatch, ["never"])

    with pytest.raises(OcrProviderError) as raised:
        label_ocr.recognize_label_image(content)

    assert raised.value.code == "ocr_provider_error"
    assert [url for url, _ in calls] == [label_ocr.BAIDU_OAUTH_URL]


def test_image_is_downscaled_further_when_quality_is_not_enough(monkeypatch):
    monkeypatch.setattr(label_ocr, "OCR_MAX_ENCODED_BYTES", 80_000)
    source = _noise_jpeg(1200, 800)

    prepared = label_ocr.prepare_ocr_image(source)

    with Image.open(io.BytesIO(prepared)) as prepared_image:
        assert max(prepared_image.size) < 1200
        assert min(prepared_image.size) >= label_ocr.OCR_MIN_SHORT_EDGE
    assert label_ocr._encoded_payload_bytes(prepared) <= 80_000


def test_generic_text_ocr_also_uses_bounded_jpeg(monkeypatch):
    buffer = io.BytesIO()
    Image.new("RGB", (3000, 2000), (240, 240, 240)).save(buffer, format="PNG")
    calls = _install_fake_baidu(monkeypatch, ["第一行", "第二行"])

    result = label_ocr.recognize_text_image(buffer.getvalue())

    assert result.raw_text == "第一行\n第二行"
    sent = base64.b64decode(calls[1][1]["data"]["image"])
    with Image.open(io.BytesIO(sent)) as sent_image:
        assert sent_image.format == "JPEG"
        assert max(sent_image.size) <= label_ocr.OCR_MAX_LONG_EDGE

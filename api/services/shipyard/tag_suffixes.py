"""Shared pallet tag-suffix normalization (B94).

The inbound manifest parser, the manual pallet-plan endpoint and the receipt
checks must agree on what a valid suffix looks like. The rules mirror the
historical receipt normalization: two positive integer parts separated by a
single hyphen (``1-1``), at most 32 characters after stripping whitespace.
"""

from __future__ import annotations


class TagSuffixError(ValueError):
    """A suffix fails the shared format rule."""


def normalize_tag_suffix(value: str | None) -> str | None:
    """Return the stripped suffix, ``None`` for blank input, or raise.

    The stored spelling is kept exactly as entered (digits only, so there is
    no case to fold); only surrounding whitespace is removed.
    """

    text = (value or "").strip()
    if not text:
        return None
    parts = text.split("-")
    if len(parts) != 2 or not all(part.isdigit() for part in parts):
        raise TagSuffixError("托盘后缀必须使用 1-1、1-2 这样的格式")
    if any(int(part) <= 0 for part in parts):
        raise TagSuffixError("托盘后缀序号必须大于 0")
    if len(text) > 32:
        raise TagSuffixError("托盘后缀不能超过 32 个字符")
    return text

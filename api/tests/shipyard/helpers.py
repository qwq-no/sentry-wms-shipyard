"""PNG fixtures shared by the retained prewarehouse label-photo tests."""

# B62: the shared upload fixture is a real 1x1 RGBA PNG (IHDR + IDAT + IEND),
# so Pillow can decode it. Upload validation requires decodable bytes.
PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
    b"\x00\x00\x00\rIDATx\x9cc8!'\xf7\x1f\x00\x04\xba\x02\x04>W\x1f\xc7"
    b"\x00\x00\x00\x00IEND\xaeB`\x82"
)

# PNG magic + IHDR only, without IDAT/IEND: it passes the magic-byte sniff
# but Pillow cannot decode it (the anti-proof fixture for upload validation).
BROKEN_PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR"
    b"\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
)

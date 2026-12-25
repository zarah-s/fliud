#!/usr/bin/env python3
"""Generate the Soroban verifier key constants from a raw gnark Groth16 VK.

Usage: vk-to-soroban.py <handlepay_identity.vk> <verifying_key.rs>

The input must be the raw (uncompressed point) encoding produced by sunspot setup /
keyraw, with one BSB22 Pedersen commitment key. See docs/PROOF_PATH.md.
"""
import struct
import sys
from pathlib import Path


def fmt_array(name: str, data: bytes, elem_len: int, nested: bool = False) -> str:
    rows = [data[i:i + elem_len] for i in range(0, len(data), elem_len)]
    assert all(len(r) == elem_len for r in rows)
    width = 15 if nested else 16
    lines = [f"pub const {name}: " + (f"[[u8; {elem_len}]; {len(rows)}]" if nested else f"[u8; {elem_len}]") + " = ["]
    for row in rows:
        indent = "    " if nested else ""
        if nested:
            lines.append(f"{indent}[")
        for i in range(0, elem_len, width):
            chunk = ", ".join(f"0x{b:02x}" for b in row[i:i + width])
            lines.append(f"{indent}    {chunk},")
        if nested:
            lines.append(f"{indent}],")
    lines.append("];")
    return "\n".join(lines)


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit("usage: vk-to-soroban.py <handlepay_identity.vk> <verifying_key.rs>")
    vk = Path(sys.argv[1]).read_bytes()
    cursor = 0

    def take(n: int) -> bytes:
        nonlocal cursor
        out = vk[cursor:cursor + n]
        if len(out) != n:
            sys.exit(f"truncated VK at offset {cursor}: wanted {n} bytes, got {len(out)}")
        cursor += n
        return out

    def u32() -> int:
        return struct.unpack(">I", take(4))[0]

    alpha = take(64)
    take(64)  # G1.Beta, unused in verification
    beta = take(128)
    gamma = take(128)
    take(64)  # G1.Delta, unused in verification
    delta = take(128)

    ic_count = u32()
    ic = b"".join(take(64) for _ in range(ic_count))

    public_committed_rows = u32()
    for _ in range(public_committed_rows):
        for _ in range(u32()):
            take(8)

    commitment_count = u32()
    if commitment_count != 1:
        sys.exit(f"expected 1 Pedersen commitment key, got {commitment_count}")
    # gnark v0.16.4 pedersen.VerifyingKey.WriteRawTo encodes G first, then GSigmaNeg (-[sigma]2).
    # The Soroban verifier pairs (commitment, PEDERSEN_G_SIGMA) and (pok, PEDERSEN_G).
    pedersen_g = take(128)
    pedersen_g_sigma = take(128)

    if cursor != len(vk):
        sys.exit(f"unexpected trailing bytes in VK: {len(vk) - cursor}")

    out = "\n\n".join([
        fmt_array("ALPHA", alpha, 64),
        fmt_array("BETA", beta, 128),
        fmt_array("GAMMA", gamma, 128),
        fmt_array("DELTA", delta, 128),
        fmt_array("IC", ic, 64, nested=True),
        fmt_array("PEDERSEN_G", pedersen_g, 128),
        fmt_array("PEDERSEN_G_SIGMA", pedersen_g_sigma, 128),
    ]) + "\n"
    Path(sys.argv[2]).write_text(out)
    print(f"wrote {sys.argv[2]} ({ic_count} IC points, {len(vk)} VK bytes)")


if __name__ == "__main__":
    main()

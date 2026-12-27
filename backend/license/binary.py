"""Kernel ELF inspection: find the license public key and fingerprint table."""

from __future__ import annotations

import hashlib
import json
import mmap
import os
import re
import struct
import subprocess
import time

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .constants import (
    DEFAULT_MAX_TABLE_SIZE,
    OFFICIAL_ED25519_PK_HEX,
    PROTOCOL_MARKERS,
    VERSION_RE,
    _VERSION_SEARCH_RE,
)
from .errors import LicenseError


def file_sha256(path: str | os.PathLike) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_binary_region(binary: str | os.PathLike, offset: int, size: int) -> bytes:
    with open(binary, "rb") as handle:
        handle.seek(offset)
        return handle.read(size)


def is_elf(binary: str | os.PathLike) -> bool:
    try:
        with open(binary, "rb") as handle:
            return handle.read(4) == b"\x7fELF"
    except OSError:
        return False


def elf_readonly_regions(binary: str | os.PathLike):
    """Return [(file_offset, size)] for read-only, non-executable PT_LOAD segments."""
    try:
        with open(binary, "rb") as handle:
            header = handle.read(64)
            if len(header) < 64 or header[:4] != b"\x7fELF" or header[4] != 2:
                return None
            e_phoff = struct.unpack_from("<Q", header, 32)[0]
            e_phentsize = struct.unpack_from("<H", header, 54)[0]
            e_phnum = struct.unpack_from("<H", header, 56)[0]
            if not e_phoff or not e_phentsize or not e_phnum or e_phnum > 4096:
                return None
            handle.seek(e_phoff)
            phdrs = handle.read(e_phentsize * e_phnum)
            if len(phdrs) != e_phentsize * e_phnum:
                return None
    except OSError:
        return None

    regions = []
    for index in range(e_phnum):
        base = index * e_phentsize
        p_type = struct.unpack_from("<I", phdrs, base)[0]
        p_flags = struct.unpack_from("<I", phdrs, base + 4)[0]
        p_offset = struct.unpack_from("<Q", phdrs, base + 8)[0]
        p_filesz = struct.unpack_from("<Q", phdrs, base + 32)[0]
        if p_type == 1 and not (p_flags & 0x3) and p_filesz:
            regions.append((p_offset, p_filesz))
    return regions or None


def elf_rodata_sections(binary: str | os.PathLike):
    """Return [(file_offset, size)] for .rodata sections, or None."""
    try:
        with open(binary, "rb") as handle:
            header = handle.read(64)
            if len(header) < 64 or header[:4] != b"\x7fELF" or header[4] != 2:
                return None
            e_shoff = struct.unpack_from("<Q", header, 40)[0]
            e_shentsize = struct.unpack_from("<H", header, 58)[0]
            e_shnum = struct.unpack_from("<H", header, 60)[0]
            e_shstrndx = struct.unpack_from("<H", header, 62)[0]
            if not e_shoff or not e_shentsize or not e_shnum or e_shstrndx >= e_shnum:
                return None
            handle.seek(e_shoff)
            shdrs = handle.read(e_shentsize * e_shnum)
            if len(shdrs) != e_shentsize * e_shnum:
                return None

        def shdr(index):
            base = index * e_shentsize
            name = struct.unpack_from("<I", shdrs, base)[0]
            sh_type = struct.unpack_from("<I", shdrs, base + 4)[0]
            sh_offset = struct.unpack_from("<Q", shdrs, base + 24)[0]
            sh_size = struct.unpack_from("<Q", shdrs, base + 32)[0]
            return name, sh_type, sh_offset, sh_size

        _name, _type, str_offset, str_size = shdr(e_shstrndx)
        with open(binary, "rb") as handle:
            handle.seek(str_offset)
            shstrtab = handle.read(str_size)
        regions = []
        for index in range(e_shnum):
            name_off, sh_type, sh_offset, sh_size = shdr(index)
            if sh_type != 1 or not sh_size:
                continue
            raw_name = shstrtab[name_off:].split(b"\x00", 1)[0]
            if raw_name == b".rodata":
                regions.append((sh_offset, sh_size))
        return regions or None
    except (OSError, struct.error):
        return None


def scan_regions(binary: str | os.PathLike, prefer_rodata: bool = False):
    if prefer_rodata:
        regions = elf_rodata_sections(binary)
        if regions:
            return regions
    regions = elf_readonly_regions(binary)
    if regions:
        return regions
    return [(0, os.path.getsize(binary))]


def find_all_bytes(binary: str | os.PathLike, needle: bytes, max_hits: int = 16):
    hits = []
    for offset, size in scan_regions(binary):
        with open(binary, "rb") as handle:
            with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
                pos = offset
                end = min(offset + size, len(mapped))
                while pos < end:
                    found = mapped.find(needle, pos, end)
                    if found < 0:
                        break
                    hits.append(found)
                    if len(hits) >= max_hits:
                        return hits
                    pos = found + 1
    return hits


def locate_key_offset(
    binary: str | os.PathLike,
    local_pk_hex: str | None = None,
    override: int | None = None,
):
    """Locate the embedded Ed25519 public key. Returns (offset, kind)."""
    official = bytes.fromhex(OFFICIAL_ED25519_PK_HEX)
    if override is not None:
        current = read_binary_region(binary, override, 32)
        if len(current) != 32:
            raise LicenseError(f"cannot read 32 bytes at pubkey offset 0x{override:x}")
        if current == official:
            return override, "official"
        if local_pk_hex and current.hex() == local_pk_hex:
            return override, "local"
        raise LicenseError(
            f"value at 0x{override:x} is neither the official nor local public key: "
            f"{current.hex()}"
        )

    official_hits = find_all_bytes(binary, official)
    if len(official_hits) == 1:
        return official_hits[0], "official"
    if len(official_hits) > 1:
        offsets = ", ".join(f"0x{hit:x}" for hit in official_hits)
        raise LicenseError(
            f"official public key occurs {len(official_hits)} times; cannot choose: {offsets}"
        )

    if local_pk_hex:
        local = bytes.fromhex(local_pk_hex)
        if len(local) != 32:
            raise LicenseError("state local_ed25519_pk is not 32 bytes")
        local_hits = find_all_bytes(binary, local)
        if len(local_hits) == 1:
            return local_hits[0], "local"
        if len(local_hits) > 1:
            offsets = ", ".join(f"0x{hit:x}" for hit in local_hits)
            raise LicenseError(
                f"local public key occurs {len(local_hits)} times; cannot choose: {offsets}"
            )

    raise LicenseError(
        f"neither the official nor local public key was found in {binary}"
    )


def check_protocol_markers(binary: str | os.PathLike):
    missing = []
    try:
        with open(binary, "rb") as handle:
            with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
                for marker in PROTOCOL_MARKERS:
                    if mapped.find(marker) < 0:
                        missing.append(marker.decode("ascii"))
    except OSError:
        return ["(unreadable binary)"]
    return missing


def enforce_protocol_markers(binary: str | os.PathLike, skip: bool = False) -> None:
    if skip or not is_elf(binary):
        return
    missing = check_protocol_markers(binary)
    if missing:
        raise LicenseError(
            "binary is missing license protocol markers: "
            + ", ".join(missing)
            + " (the license protocol may have changed)"
        )


def _decode_table_at(buf: bytes, offset: int, table_key: bytes, total: int):
    if total < 28 or offset + total > len(buf):
        raise ValueError("fingerprint table range is out of bounds")
    nonce = buf[offset:offset + 12]
    ciphertext = buf[offset + 12:offset + total]
    plaintext = AESGCM(table_key).decrypt(nonce, ciphertext, b"")
    return json.loads(plaintext.decode("utf-8")), plaintext


def _discover_table_total(
    buf: bytes,
    offset: int,
    table_key: bytes,
    max_plaintext: int,
    region_end: int,
):
    nonce = buf[offset:offset + 12]
    available = min(max_plaintext, region_end - offset - 12, len(buf) - offset - 12)
    if available < 32:
        raise ValueError("candidate table region is too short")
    decryptor = Cipher(
        algorithms.AES(table_key), modes.CTR(nonce + b"\x00\x00\x00\x02")
    ).decryptor()
    plaintext = decryptor.update(buf[offset + 12:offset + 12 + available])

    depth = 0
    in_string = False
    escaped = False
    candidates = 0
    for index, byte in enumerate(plaintext):
        if in_string:
            if escaped:
                escaped = False
            elif byte == 0x5C:
                escaped = True
            elif byte == 0x22:
                in_string = False
        else:
            if byte == 0x22:
                in_string = True
            elif byte in (0x7B, 0x5B):
                depth += 1
            elif byte in (0x7D, 0x5D):
                depth -= 1
                if depth == 0:
                    candidates += 1
                    end = index + 1
                    lengths = [end]
                    cursor = end
                    while cursor < len(plaintext) and plaintext[cursor] in b" \t\r\n" and cursor - end < 16:
                        cursor += 1
                        lengths.append(cursor)
                    for plaintext_len in lengths:
                        if plaintext_len + 16 > available:
                            continue
                        try:
                            AESGCM(table_key).decrypt(
                                nonce,
                                buf[offset + 12:offset + 12 + plaintext_len + 16],
                                None,
                            )
                            return 12 + plaintext_len + 16
                        except Exception:
                            pass
                    if candidates >= 64:
                        break
                elif depth < 0:
                    break
    raise ValueError("no GCM-valid JSON fingerprint table found at candidate offset")


def locate_fp_table(
    binary: str | os.PathLike,
    table_key: bytes,
    table_offset: int | None = None,
    table_total: int | None = None,
    max_plaintext: int = DEFAULT_MAX_TABLE_SIZE,
):
    """Locate and decrypt the fingerprint table. Returns (offset, total, table)."""
    if table_offset is not None:
        total = table_total
        if total is None:
            buf = read_binary_region(
                binary,
                table_offset,
                min(max_plaintext + 28, os.path.getsize(binary) - table_offset),
            )
            total = _discover_table_total(buf, 0, table_key, max_plaintext, len(buf))
        buf = read_binary_region(binary, table_offset, total)
        table, _ = _decode_table_at(buf, 0, table_key, total)
        return table_offset, total, table

    region_sets = [scan_regions(binary, prefer_rodata=True)]
    all_regions = scan_regions(binary)
    if all_regions != region_sets[0]:
        region_sets.append(all_regions)

    with open(binary, "rb") as handle:
        for regions in region_sets:
            for region_offset, region_size in regions:
                handle.seek(region_offset)
                data = handle.read(region_size)
                if len(data) < 32:
                    continue
                encryptor = Cipher(algorithms.AES(table_key), modes.ECB()).encryptor()
                for index in range(0, len(data) - 28):
                    keystream = encryptor.update(data[index:index + 12] + b"\x00\x00\x00\x02")
                    block = bytes(
                        left ^ right
                        for left, right in zip(data[index + 12:index + 28], keystream)
                    )
                    if not re.match(rb'\s*\{\s*"', block):
                        continue
                    try:
                        total = _discover_table_total(
                            data, index, table_key, max_plaintext, len(data)
                        )
                        table, _ = _decode_table_at(data, index, table_key, total)
                    except Exception:
                        continue
                    return region_offset + index, total, table
    raise ValueError("no fingerprint table decryptable with this TableKey was found")


def version_from_path(binary: str | os.PathLike) -> str | None:
    parent = os.path.basename(os.path.dirname(os.path.abspath(binary)))
    match = re.search(r"chromium-(\d+(?:\.\d+)+)", parent)
    return match.group(1) if match else None


def version_from_binary(binary: str | os.PathLike) -> str | None:
    try:
        result = subprocess.run(
            [str(binary), "--version"],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except Exception:
        return None
    text = (result.stdout or "") + "\n" + (result.stderr or "")
    match = re.search(r"CloakBrowser\s+(\d+(?:\.\d+)+)", text)
    if match:
        return match.group(1)
    match = _VERSION_SEARCH_RE.search(text)
    return match.group(0) if match else None


def detect_version(binary: str | os.PathLike) -> str | None:
    return version_from_path(binary) or version_from_binary(binary)


def resolve_version(
    explicit: str | None,
    binary: str | os.PathLike | None,
    state: dict | None,
    *,
    purpose: str = "operation",
) -> str:
    if explicit:
        return explicit
    if binary:
        detected = detect_version(binary)
        if detected:
            return detected
        raise LicenseError(
            f"{purpose}: cannot detect kernel version from {binary}; pass --version explicitly"
        )
    if state:
        versions = sorted(state.get("kernels", {}), key=lambda value: tuple(int(x) for x in value.split(".")) if all(part.isdigit() for part in value.split(".")) else (0,))
        if len(versions) == 1:
            return versions[0]
        if len(versions) > 1:
            raise LicenseError(
                f"{purpose}: state has multiple versions ({', '.join(versions)}); specify one"
            )
    raise LicenseError(f"{purpose}: kernel version is required")


def is_valid_version(version: str) -> bool:
    return bool(VERSION_RE.fullmatch(version))

"""GRF 0x102/0x103（檔名與內容 DES 混淆）讀取器。
python grf102.py list <grf> <regex>
python grf102.py extract <grf> <out_dir> <regex>
"""
import struct, zlib, sys, os, re

IP = [58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6,64,56,48,40,32,24,16,8,
      57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7]
FP = [40,8,48,16,56,24,64,32,39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,
      36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25]
E = [32,1,2,3,4,5,4,5,6,7,8,9,8,9,10,11,12,13,12,13,14,15,16,17,16,17,18,19,20,21,20,21,22,23,24,25,
     24,25,26,27,28,29,28,29,30,31,32,1]
P = [16,7,20,21,29,12,28,17,1,15,23,26,5,18,31,10,2,8,24,14,32,27,3,9,19,13,30,6,22,11,4,25]
S = [
 [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7, 0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8, 4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0, 15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
 [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10, 3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5, 0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15, 13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
 [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8, 13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1, 13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7, 1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
 [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15, 13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9, 10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4, 3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14],
 [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9, 14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6, 4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14, 11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
 [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11, 10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8, 9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6, 4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
 [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1, 13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6, 1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2, 6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
 [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7, 1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2, 7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8, 2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
]


def perm(v, table, nbits):
    out = 0
    for t in table:
        out = (out << 1) | ((v >> (nbits - t)) & 1)
    return out


def f(r):
    x = perm(r, E, 32)
    out = 0
    for i in range(8):
        six = (x >> (42 - 6 * i)) & 0x3f
        row = ((six >> 4) & 2) | (six & 1)
        col = (six >> 1) & 0xf
        out = (out << 4) | S[i][row * 16 + col]
    return perm(out, P, 32)


_cache = {}
def des_block(b8):
    c = _cache.get(b8)
    if c is not None:
        return c
    v = perm(int.from_bytes(b8, 'big'), IP, 64)
    L, R = v >> 32, v & 0xffffffff
    L ^= f(R)
    out = perm((L << 32) | R, FP, 64).to_bytes(8, 'big')
    if len(_cache) < 2_000_000:
        _cache[b8] = out
    return out


SUB = {0x00: 0x2B, 0x2B: 0x00, 0x6C: 0x80, 0x80: 0x6C, 0x01: 0x68, 0x68: 0x01, 0x48: 0x77, 0x77: 0x48,
       0x60: 0xFF, 0xFF: 0x60, 0xB9: 0xC0, 0xC0: 0xB9, 0xFE: 0xEB, 0xEB: 0xFE}


def shuffle_dec(b):
    return bytes([b[3], b[4], b[6], b[0], b[1], b[2], b[5], SUB.get(b[7], b[7])])


def decode(buf, mixed, entry_len):
    buf = bytearray(buf)
    n = len(buf) // 8
    for i in range(min(20, n)):
        buf[i*8:i*8+8] = des_block(bytes(buf[i*8:i*8+8]))
    if not mixed:
        return bytes(buf)
    digits = 1; i = 10
    while i <= entry_len:
        digits += 1; i *= 10
    cycle = 1 if digits < 3 else digits + 1 if digits < 5 else digits + 9 if digits < 7 else digits + 15
    j = 0
    for i in range(20, n):
        if i % cycle == 0:
            buf[i*8:i*8+8] = des_block(bytes(buf[i*8:i*8+8])); continue
        if j == 7:
            buf[i*8:i*8+8] = shuffle_dec(bytes(buf[i*8:i*8+8])); j = 0
        j += 1
    return bytes(buf)


def decode_name(raw):
    out = bytearray()
    for i in range(0, len(raw) - len(raw) % 8, 8):
        blk = bytes(((c << 4) | (c >> 4)) & 0xff for c in raw[i:i+8])
        out += des_block(blk)
    return bytes(out).split(b'\0')[0]


def open_grf(path):
    fh = open(path, 'rb')
    h = fh.read(46)
    off, seed, cnt, ver = struct.unpack_from('<IIII', h, 30)
    assert ver in (0x102, 0x103), hex(ver)
    n = cnt - seed - 7
    fh.seek(off + 46)
    tbl = fh.read()
    ents = []
    o = 0
    for _ in range(n):
        ln = struct.unpack_from('<I', tbl, o)[0]
        o2 = o + ln + 4
        typ = tbl[o2 + 12]
        if typ & 1:
            name = decode_name(tbl[o + 6:o + 4 + ln]).decode('cp949', 'replace')
            a, b, c = struct.unpack_from('<III', tbl, o2)
            srclen_al = b - 37579
            declen = c
            srclen = a - c - 715
            pos = struct.unpack_from('<I', tbl, o2 + 13)[0] + 46
            ext = name.lower().rsplit('.', 1)[-1]
            mixed = ext not in ('gnd', 'gat', 'act', 'str')
            ents.append((name, srclen, srclen_al, declen, pos, mixed))
        o = o2 + 17
    return fh, ents


def read_entry(fh, e):
    name, srclen, al, declen, pos, mixed = e
    fh.seek(pos)
    buf = decode(fh.read(al), mixed, srclen)
    return zlib.decompress(buf[:srclen])[:declen]


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    cmd, grf = sys.argv[1], sys.argv[2]
    fh, ents = open_grf(grf)
    if cmd == 'list':
        rx = re.compile(sys.argv[3], re.I)
        for e in ents:
            if rx.search(e[0]):
                print(e[0], e[3])
    else:
        out, rx = sys.argv[3], re.compile(sys.argv[4], re.I)
        k = 0
        for e in ents:
            if rx.search(e[0]):
                p = os.path.join(out, *e[0].split('\\'))
                os.makedirs(os.path.dirname(p), exist_ok=True)
                try:
                    open(p, 'wb').write(read_entry(fh, e)); k += 1
                except Exception as ex:
                    print('skip', e[0], ex)
        print(k, 'files')

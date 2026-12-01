"""最小 GRF 0x200 讀取器。
python grf.py list <grf> <regex>
python grf.py extract <grf> <out_dir> <regex>   （路徑保留在 out_dir 底下）
"""
import struct, zlib, sys, os, re


def open_grf(path):
    f = open(path, 'rb')
    h = f.read(46)
    ver = struct.unpack_from('<I', h, 42)[0]
    if ver == 0x300:   # 新版（台服 Event Horizon 檔頭）：64 位元 offset，檔案表前多 4 bytes
        off = struct.unpack_from('<Q', h, 30)[0]
        f.seek(off + 46 + 4)
    else:
        assert ver == 0x200, hex(ver)
        off = struct.unpack_from('<I', h, 30)[0]
        f.seek(off + 46)
    csize, rsize = struct.unpack('<II', f.read(8))
    tbl = zlib.decompress(f.read(csize))
    entries = {}
    o = 0
    efmt, elen = ('<IIIBQ', 21) if ver == 0x300 else ('<IIIBI', 17)
    while o < len(tbl):
        e = tbl.index(b'\0', o)
        raw = tbl[o:e]; o = e + 1
        cs, ca, rs, fl, fo = struct.unpack_from(efmt, tbl, o); o += elen
        if not fl & 1:
            continue
        try:
            name = raw.decode('cp949')
        except UnicodeDecodeError:
            name = raw.decode('cp949', 'replace')
        entries[name.lower()] = (name, cs, ca, rs, fl, fo)
    return f, entries


def read_entry(f, ent):
    name, cs, ca, rs, fl, fo = ent
    if fl & 6:
        raise ValueError('encrypted: ' + name)
    f.seek(fo + 46)
    return zlib.decompress(f.read(ca))[:rs] if cs != rs or True else None


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    cmd, grf = sys.argv[1], sys.argv[2]
    f, ents = open_grf(grf)
    if cmd == 'list':
        rx = re.compile(sys.argv[3], re.I)
        for k, e in ents.items():
            if rx.search(e[0]):
                print(e[0], e[3])
    elif cmd == 'extract':
        out, rx = sys.argv[3], re.compile(sys.argv[4], re.I)
        n = 0
        for k, e in ents.items():
            if rx.search(e[0]):
                p = os.path.join(out, *e[0].split('\\'))
                os.makedirs(os.path.dirname(p), exist_ok=True)
                try:
                    open(p, 'wb').write(read_entry(f, e)); n += 1
                except Exception as ex:
                    print('skip', e[0], ex)
        print(n, 'files')

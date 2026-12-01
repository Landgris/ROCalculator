"""RO .spr/.act → 剪影 sprite strip (PNG)。
用法: python spr2sil.py <out_dir> <scale> <job:sex:head:action> ...
action = 動作類型*8 + 方向；方向 0 = 面向正前方(南)。走路 = 8，站立 = 0，坐下 = 16，撿取 = 24，戰鬥待機 = 32，攻擊 = 40...
"""
import struct, sys, os, json
from PIL import Image

ROOT = r"D:\Project\RagnarokRebuildTcp\RagnarokRebuildTcp\RebuildClient\Assets\Sprites\Characters"


def read_spr(path):
    b = open(path, 'rb').read()
    assert b[:2] == b'SP'
    minor, major = b[2], b[3]
    ver = major + minor / 10
    n_idx = struct.unpack_from('<H', b, 4)[0]
    o = 6
    n_rgba = 0
    if ver >= 2.0:
        n_rgba = struct.unpack_from('<H', b, 6)[0]; o = 8
    imgs = []
    for _ in range(n_idx):
        w, h = struct.unpack_from('<HH', b, o); o += 4
        if ver >= 2.1:
            size = struct.unpack_from('<H', b, o)[0]; o += 2
            data = b[o:o + size]; o += size
            out = bytearray(); i = 0
            while i < len(data):
                c = data[i]; i += 1
                if c == 0:
                    out += b'\0' * data[i]; i += 1
                else:
                    out.append(c)
            px = bytes(out[:w * h]).ljust(w * h, b'\0')
        else:
            px = b[o:o + w * h]; o += w * h
        m = Image.frombytes('L', (w, h), bytes(255 if p else 0 for p in px)) if w and h else None
        imgs.append(m)
    for _ in range(n_rgba):
        w, h = struct.unpack_from('<HH', b, o); o += 4
        raw = b[o:o + w * h * 4]; o += w * h * 4
        a = bytes(raw[i * 4] for i in range(w * h))  # ABGR，第一個 byte 是 alpha
        m = Image.frombytes('L', (w, h), a).transpose(Image.FLIP_TOP_BOTTOM).point(lambda v: 255 if v > 40 else 0)
        imgs.append(m)
    return imgs, n_idx


def read_act(path):
    b = open(path, 'rb').read()
    assert b[:2] == b'AC'
    minor, major = b[2], b[3]
    ver = major + minor / 10
    n_act = struct.unpack_from('<H', b, 4)[0]
    o = 16
    acts = []
    for _ in range(n_act):
        nf = struct.unpack_from('<I', b, o)[0]; o += 4
        frames = []
        for _ in range(nf):
            o += 32
            nl = struct.unpack_from('<I', b, o)[0]; o += 4
            layers = []
            for _ in range(nl):
                x, y, spr, mirror = struct.unpack_from('<iiii', b, o); o += 16
                sx = sy = 1.0; stype = 0
                if ver >= 2.0:
                    o += 4
                    sx = sy = struct.unpack_from('<f', b, o)[0]; o += 4
                    if ver >= 2.4:
                        sy = struct.unpack_from('<f', b, o)[0]; o += 4
                    o += 4  # rotation
                    stype = struct.unpack_from('<i', b, o)[0]; o += 4
                    if ver >= 2.5:
                        o += 8
                layers.append(dict(x=x, y=y, spr=spr, mirror=mirror, sx=sx, sy=sy, stype=stype))
            if ver >= 2.0:
                o += 4  # event
            anchors = []
            if ver >= 2.3:
                na = struct.unpack_from('<i', b, o)[0]; o += 4
                for _ in range(na):
                    ax, ay = struct.unpack_from('<ii', b, o + 4); o += 16
                    anchors.append((ax, ay))
            frames.append(dict(layers=layers, anchors=anchors))
        acts.append(frames)
    delays = []
    if ver >= 2.1:
        ns = struct.unpack_from('<i', b, o)[0]; o += 4 + 40 * ns
    if ver >= 2.2:
        delays = list(struct.unpack_from('<%df' % n_act, b, o))
    return acts, delays


def draw_layers(canvas, imgs, n_idx, layers, ox, oy):
    for L in layers:
        if L['spr'] < 0:
            continue
        idx = L['spr'] + (n_idx if L['stype'] == 1 else 0)
        if idx >= len(imgs) or imgs[idx] is None:
            continue
        im = imgs[idx]
        if L['mirror']:
            im = im.transpose(Image.FLIP_LEFT_RIGHT)
        if L['sx'] != 1 or L['sy'] != 1:
            im = im.resize((max(1, round(im.width * L['sx'])), max(1, round(im.height * abs(L['sy'])))), Image.NEAREST)
        px = ox + L['x'] - im.width // 2
        py = oy + L['y'] - im.height // 2
        canvas.paste(255, (px, py), im)


def render(job, sex, head, action):
    sexk = '남' if sex == 'm' else '여'
    bdir = 'BodyMale' if sex == 'm' else 'BodyFemale'
    hdir = 'HeadMale' if sex == 'm' else 'HeadFemale'
    bspr, bn = read_spr(os.path.join(ROOT, bdir, f'{job}_{sexk}.spr'))
    bact, bdel = read_act(os.path.join(ROOT, bdir, f'{job}_{sexk}.act'))
    hspr, hn = read_spr(os.path.join(ROOT, hdir, f'{head}_{sexk}.spr'))
    hact, _ = read_act(os.path.join(ROOT, hdir, f'{head}_{sexk}.act'))
    frames = bact[action]
    hframes = hact[action]
    S = 300
    out = []
    for i, f in enumerate(frames):
        c = Image.new('L', (S, S), 0)
        ox = oy = S // 2
        draw_layers(c, bspr, bn, f['layers'], ox, oy)
        hf = hframes[i % len(hframes)]
        dx = dy = 0
        if f['anchors'] and hf['anchors']:
            dx = f['anchors'][0][0] - hf['anchors'][0][0]
            dy = f['anchors'][0][1] - hf['anchors'][0][1]
        draw_layers(c, hspr, hn, hf['layers'], ox + dx, oy + dy)
        out.append(c)
    delay = bdel[action] * 25 if bdel else 100  # 1 tick ≈ 25ms
    return out, delay


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    out_dir, scale = sys.argv[1], int(sys.argv[2])
    os.makedirs(out_dir, exist_ok=True)
    meta = {}
    for spec in sys.argv[3:]:
        job, sex, head, action = spec.split(':')
        frames, delay = render(job, sex, head, int(action))
        box = None
        for f in frames:
            bb = f.getbbox()
            if bb:
                box = bb if not box else (min(box[0], bb[0]), min(box[1], bb[1]), max(box[2], bb[2]), max(box[3], bb[3]))
        # 左右對稱裁切，讓原點在中間
        cx = 150
        half = max(cx - box[0], box[2] - cx) + 1
        box = (cx - half, box[1] - 1, cx + half, box[3] + 1)
        w, h = box[2] - box[0], box[3] - box[1]
        strip = Image.new('LA', (w * len(frames), h), (0, 0))
        for i, f in enumerate(frames):
            a = f.crop(box)
            strip.paste(Image.merge('LA', (Image.new('L', a.size, 0), a)), (i * w, 0))
        if scale != 1:
            strip = strip.resize((strip.width * scale, strip.height * scale), Image.NEAREST)
        name = f'{job}_{sex}_{head}_{action}'
        key = f'sil_{len(meta)}'
        strip.save(os.path.join(out_dir, key + '.png'))
        meta[key] = dict(src=name, frames=len(frames), w=w * scale, h=h * scale, delay=round(delay))
        print(key, name, len(frames), 'frames', w, 'x', h, 'delay', round(delay), 'ms')
    json.dump(meta, open(os.path.join(out_dir, 'meta.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()

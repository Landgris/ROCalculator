"""產生載入畫面用的職業走路剪影：img/loader/<ver>/<job>_<sex>.png + js/loader_runner_data.js
python build_loader.py <scratch> <project>
"""
import sys, os, json, random
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from spr2sil import read_spr, read_act, draw_layers
from PIL import Image

sys.stdout.reconfigure(encoding='utf-8')
SCR, PROJ = sys.argv[1], sys.argv[2]
SPR = lambda base, *p: os.path.join(SCR, base, 'data', 'sprite', *p)

ZERO = [('로드나이트', 'lord_knight'), ('팔라딘', 'paladin'), ('하이위저드', 'high_wizard'), ('프로페서', 'professor'),
        ('스나이퍼', 'sniper'), ('클라운', 'clown'), ('집시', 'gypsy'), ('하이프리', 'high_priest'), ('챔피온', 'champion'),
        ('화이트스미스', 'whitesmith'), ('크리에이터', 'creator'), ('어쌔신크로스', 'assassin_cross'), ('스토커', 'stalker')]
RO4 = ['dragon_knight', 'imperial_guard', 'arch_mage', 'elemetal_master', 'windhawk', 'troubadour', 'trouvere',
       'cardinal', 'inquisitor', 'meister', 'biolo', 'shadow_cross', 'abyss_chaser', 'sky_emperor', 'soul_ascetic',
       'night_watch', 'hyper_novice', 'shinkiro', 'shiranui', 'spirit_handler']
WALK_S = 8   # 走路、面向正前方
rng = random.Random(20261201)


def render(body_spr, body_act, head_spr, head_act, action):
    bspr, bn = read_spr(body_spr); bact, bdel = read_act(body_act)
    hspr, hn = read_spr(head_spr); hact, _ = read_act(head_act)
    frames, hframes = bact[action], hact[action]
    out = []
    for i, f in enumerate(frames):
        c = Image.new('L', (300, 300), 0)
        draw_layers(c, bspr, bn, f['layers'], 150, 150)
        hf = hframes[i % len(hframes)]
        dx = dy = 0
        if f['anchors'] and hf['anchors']:
            dx = f['anchors'][0][0] - hf['anchors'][0][0]; dy = f['anchors'][0][1] - hf['anchors'][0][1]
        draw_layers(c, hspr, hn, hf['layers'], 150 + dx, 150 + dy)
        out.append(c)
    return out, round(bdel[action] * 25) if bdel else 100


def strip(frames):
    box = None
    for f in frames:
        bb = f.getbbox()
        if bb:
            box = bb if not box else (min(box[0], bb[0]), min(box[1], bb[1]), max(box[2], bb[2]), max(box[3], bb[3]))
    half = max(150 - box[0], box[2] - 150) + 1
    box = (150 - half, box[1] - 1, 150 + half, box[3] + 1)
    w, h = box[2] - box[0], box[3] - box[1]
    im = Image.new('LA', (w * len(frames), h), (0, 0))
    for i, f in enumerate(frames):
        a = f.crop(box)
        im.paste(Image.merge('LA', (Image.new('L', a.size, 0), a)), (i * w, 0))
    return im, w, h


def heads(race, sexk):
    d = SPR('ro', race, '머리통', sexk)
    ids = sorted(int(n.split('_')[0]) for n in os.listdir(d) if n.endswith('.spr') and os.path.exists(os.path.join(d, n[:-4] + '.act')))
    return d, ids


manifest = {'zero': [], 'ro': []}
jobs = [('zero', 'zero', kr, en) for kr, en in ZERO] + [('ro', 'ro', en, en) for en in RO4]
for ver, base, fname, key in jobs:
    for sex, sexk in (('m', '남'), ('f', '여')):
        race = '도람족' if fname == 'spirit_handler' else '인간족'
        bdir = SPR(base, race, '몸통', sexk)
        b = os.path.join(bdir, f'{fname}_{sexk}')
        if not os.path.exists(b + '.spr') or not os.path.exists(b + '.act'):
            continue
        hdir, ids = heads(race, sexk)
        hid = rng.choice(ids)
        h = os.path.join(hdir, f'{hid}_{sexk}')
        frames, delay = render(b + '.spr', b + '.act', h + '.spr', h + '.act', WALK_S)
        im, w, hh = strip(frames)
        rel = f'img/loader/{ver}/{key}_{sex}.png'
        os.makedirs(os.path.join(PROJ, 'img', 'loader', ver), exist_ok=True)
        im.save(os.path.join(PROJ, *rel.split('/')), optimize=True)
        manifest[ver].append(dict(src=rel, n=len(frames), w=w, h=hh, delay=delay))
        print(ver, key, sex, 'head', hid, len(frames), 'f', w, 'x', hh, delay, 'ms')

js = ('// 自動產生（scratchpad/build_loader.py）：載入畫面的職業走路剪影。\n'
      '// zero = 進階二轉、ro = 四轉；每格 w×h，n 幀橫排，delay 為每幀毫秒（取自 .act）。\n'
      'window.LOADER_RUNNERS = ' + json.dumps(manifest, ensure_ascii=False, separators=(',', ':')) + ';\n')
open(os.path.join(PROJ, 'js', 'loader_runner_data.js'), 'w', encoding='utf-8').write(js)
print({k: len(v) for k, v in manifest.items()})

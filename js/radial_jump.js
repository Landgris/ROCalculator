/*
 * 圓環快速跳轉（radial menu）：在指定區域的空白處「左鍵按住」0.1 秒，以游標為中心跳出圓環，
 * 移到某個區塊上放開就觸發 select 事件；在中心放開或按 Esc 取消。手機長按同樣可用。
 *
 * 圈數：
 *   inner：一整圈（傳 null 代表該位置留空：不畫、不能選）
 *   outer：一整圈，跟 inner 同樣格數、逐格對齊
 *   extra：第三圈（選用），只佔右側 1/4 圓（45°~135°）
 *   start-steps：第 0 格的起點往逆時針偏幾格（0.5 = 第 0 格置中在正上方；1 = 第 0、1 格分在正上方兩側）
 *
 * 按在輸入框、下拉、按鈕、勾選框等可操作元件上不會觸發，避免影響原本的操作。
 *
 * 使用方式（見 index.html）：
 *   <radial-jump-menu container=".EquipBlock" :inner="[{id,label}]" :outer="[{id,label}|null]" :extra="[{id,label}]"
 *       :t="t" v-on:select="onJumpToEquipPart"></radial-jump-menu>
 */
(function () {
    const HOLD_MS = 100;
    const MOVE_CANCEL_PX = 8;
    const ARM_PX = 10;
    const R_CENTER = 50;     // 中心取消區半徑
    // 一般版：格子夠大，裝備名稱底下列出 1~4 洞的物品；畫面太小（手機）改用精簡版，只顯示裝備名稱
    const GEO_FULL = { inner: 285, outer: 420, extra: 492 };
    const GEO_COMPACT = { inner: 165, outer: 262, extra: 334 };
    const FULL_MIN_SCALE = 0.7; // 一般版要縮得比這個小才放得下時，改用精簡版
    const LABEL_LINE = 15, SUB_LINE = 14, SLOT_LINE = 12; // 各種文字的行高
    const LABEL_PX = 13, SUB_PX = 10.5, SLOT_PX = 10;       // 各種文字的字寬
    const RING_GAP = 8;     // 圈與圈之間的縫
    const GAP_DEG = 2.4;     // 區塊之間的縫
    const MAX_SCALE = 1.3;   // 畫面夠大時放大 30%；畫面不夠時依視窗縮小到放得下
    const MIN_SCALE = 0.6;
    const EDGE = 8;          // 離視窗邊緣保留的距離
    const EXTRA_START = 45, EXTRA_SPAN = 90; // 第三圈：右側 1/4 圓
    const INTERACTIVE = 'input, textarea, select, button, a, label, [contenteditable], .el-select, .el-input, .el-input-number, '
        + '.el-button, .el-checkbox, .el-switch, .el-slider, .el-radio, .game-desc-window, .el-dialog, '
        + '.el-tabs__item, .el-collapse-item__header, .el-dropdown, .el-tag, .el-table, [role="button"], [role="tab"]';

    const rad = (deg) => (deg - 90) * Math.PI / 180; // 0 度在正上方，順時針
    const pt = (r, deg) => [Math.cos(rad(deg)) * r, Math.sin(rad(deg)) * r];

    // 小字依 wedge 寬度截斷：中日韓字算 1、其他算 0.55
    function fitText(str, units) {
        if (!str) return '';
        let w = 0, out = '';
        for (const ch of str) {
            w += /[⺀-￯]/.test(ch) ? 1 : 0.55;
            if (w > units) return out.replace(/\s+$/, '') + '…';
            out += ch;
        }
        return out;
    }

    function textUnits(str) {
        let w = 0;
        for (const ch of str) w += /[⺀-￯]/.test(ch) ? 1 : 0.55;
        return w;
    }

    function wedgePath(r0, r1, a0, a1) {
        const [x0, y0] = pt(r1, a0), [x1, y1] = pt(r1, a1), [x2, y2] = pt(r0, a1), [x3, y3] = pt(r0, a0);
        const large = a1 - a0 > 180 ? 1 : 0;
        return `M${x0} ${y0} A${r1} ${r1} 0 ${large} 1 ${x1} ${y1} L${x2} ${y2} A${r0} ${r0} 0 ${large} 0 ${x3} ${y3} Z`;
    }

    // 區塊在高度 y 這一行的可用範圍（水平線切過區塊的左右邊界，從 cx 往兩邊找），回傳 { x: 中點, width }
    function lineRoom(r0, r1, mid, half, cx, y, h) {
        const inside = (x, yy) => {
            const r = Math.hypot(x, yy);
            if (r < r0 || r > r1) return false;
            let d = (Math.atan2(yy, x) * 180 / Math.PI + 90 - mid) % 360;
            if (d > 180) d -= 360; else if (d < -180) d += 360;
            return Math.abs(d) <= half;
        };
        const ok = (x) => inside(x, y - h / 2) && inside(x, y + h / 2);
        if (!ok(cx)) return { x: cx, width: 40 };
        let a = cx, b = cx;
        while (ok(a - 2)) a -= 2;
        while (ok(b + 2)) b += 2;
        return { x: (a + b) / 2, width: Math.max(b - a - 6, 40) };
    }

    // 一格裡的文字：部位、裝備名稱、各洞物品，由上往下排
    function wedgeLines(it, r0, r1, mid, half, cx, cy, showSlots) {
        const rows = [{ text: it.label, cls: '', lh: LABEL_LINE, px: LABEL_PX, keep: true }];
        if (it.sub) rows.push({ text: it.sub, cls: 'rj-sub', lh: SUB_LINE, px: SUB_PX });
        if (showSlots) (it.slots || []).forEach(s => rows.push({ text: s, cls: 'rj-slot', lh: SLOT_LINE, px: SLOT_PX }));
        let y = cy - rows.reduce((n, r) => n + r.lh, 0) / 2;
        return rows.map(r => {
            const ly = y + r.lh / 2;
            y += r.lh;
            if (r.keep && rows.length === 1) return { text: r.text, cls: r.cls, x: cx, y: ly };
            const room = lineRoom(r0, r1, mid, half, cx, ly, r.px * 0.8);
            const text = r.keep ? r.text : fitText(r.text, room.width / r.px);
            // 盡量對齊格子中心，放不下才往有空間的那邊移，免得每一行左右歪來歪去
            const slack = Math.max(0, (room.width - textUnits(text) * r.px) / 2);
            return { text, cls: r.cls, x: Math.max(room.x - slack, Math.min(room.x + slack, cx)), y: ly };
        });
    }

    // 一圈的區塊：start = 第一格的起始角度，span = 這一圈佔的角度。
    // 項目可帶 span: n 佔 n 格（例：套裝效果一次佔兩格）；null = 留空一格
    function ringLayout(items, r0, r1, start, span, showSlots) {
        const slots = items.reduce((n, it) => n + ((it && it.span) || 1), 0);
        if (!slots) return { start, span, step: 0, wedges: [], slotMap: [] };
        const step = span / slots;
        const wedges = [], slotMap = [];
        let at = 0;
        items.forEach((it, i) => {
            const n = (it && it.span) || 1;
            const a0 = start + at * step + GAP_DEG / 2, a1 = start + (at + n) * step - GAP_DEG / 2;
            const mid = start + (at + n / 2) * step;
            const [lx, ly] = pt(r0 + (r1 - r0) * (showSlots && r0 < 100 ? 0.65 : 0.56), mid); // 文字稍微偏外側：越外面弧越寬（內圈要放洞的物品，再往外一點）
            const w = { key: (it && it.id) || ('empty-' + i), id: it ? it.id : null, label: it ? it.label : '', empty: !it,
                lines: it ? wedgeLines(it, r0, r1, mid, (a1 - a0) / 2, lx, ly, showSlots) : [],
                path: wedgePath(r0, r1, a0, a1) };
            wedges.push(w);
            for (let k = 0; k < n; k++) slotMap.push(w);
            at += n;
        });
        return { start, span, step, wedges, slotMap };
    }

    Vue.component('radial-jump-menu', {
        props: {
            container: { type: String, required: true },   // 哪個區域內按住才觸發（CSS selector）
            inner: { type: Array, default: () => [] },
            outer: { type: Array, default: () => [] },
            extra: { type: Array, default: () => [] },
            startSteps: { type: Number, default: 0.5 },
            // 選用：detail(id) → { title, lines: [{ text, kind }] }，顯示在外圈正上方兩格（該處的 outer 項目要傳 null）
            detail: { type: Function, default: null },
            t: { type: Function, required: true },
        },
        data() {
            return { open: false, cx: 0, cy: 0, hover: null, armed: false, scale: 1, compact: false };
        },
        computed: {
            geo() { return this.compact ? GEO_COMPACT : GEO_FULL; },
            // 整圈的第一格置中在正上方
            innerRing() { const s = 360 / Math.max(this.inner.reduce((n, it) => n + ((it && it.span) || 1), 0), 1); return ringLayout(this.inner, R_CENTER + RING_GAP, this.geo.inner, -s * this.startSteps, 360, !this.compact); },
            outerRing() { const s = 360 / Math.max(this.outer.reduce((n, it) => n + ((it && it.span) || 1), 0), 1); return ringLayout(this.outer, this.geo.inner + RING_GAP, this.geo.outer, -s * this.startSteps, 360, !this.compact); },
            extraRing() { return ringLayout(this.extra, this.geo.outer + RING_GAP, this.geo.extra, EXTRA_START, EXTRA_SPAN, !this.compact); },
            hoverLabel() {
                const all = [...this.innerRing.wedges, ...this.outerRing.wedges, ...this.extraRing.wedges];
                const w = all.find(x => x.id && x.id === this.hover);
                return w ? w.label : this.t('ui.radial.cancel', '放開取消');
            },
            // 外圈正上方兩格的「詳細」區
            detailBox() {
                if (!this.detail) return null;
                const step = 360 / Math.max(this.outer.length, 1);
                const r0 = this.geo.inner + RING_GAP, r1 = this.geo.outer;
                const info = this.hover ? this.detail(this.hover) : null;
                const LINE = 15, MAX = this.compact ? 5 : 8;
                const wide = this.compact ? 0 : 8; // 一般版的詳細區比較寬
                const out = [];
                if (info) {
                    out.push({ text: fitText(info.title, 13 + wide), kind: 'title' });
                    const rest = info.lines || [];
                    const room = MAX - 1;
                    rest.slice(0, rest.length > room ? room - 1 : room).forEach(l => out.push({ text: fitText(l.text, 14 + wide), kind: l.kind }));
                    if (rest.length > room) out.push({ text: '… +' + (rest.length - room + 1), kind: 'note' });
                } else {
                    out.push({ text: this.t('ui.radial.detailhint', '移到部位上查看詳細'), kind: 'hint' });
                }
                const top = -(r1 + r0) / 2 - (out.length - 1) * LINE / 2 - 4;
                return { path: wedgePath(r0, r1, -step + GAP_DEG / 2, step - GAP_DEG / 2),
                    lines: out.map((l, i) => Object.assign(l, { y: top + i * LINE })) };
            },
            labelWedges() {
                const tag = (ws, ring, ringClass) => ws.filter(w => !w.empty).map(w => Object.assign({ ring, ringClass }, w));
                return [...tag(this.extraRing.wedges, 'e', 'rj-extra'), ...tag(this.outerRing.wedges, 'o', 'rj-outer'), ...tag(this.innerRing.wedges, 'i', '')];
            },
            size() { return (this.extra.length ? this.geo.extra : this.geo.outer) * 2 + 8; },
        },
        mounted() {
            this._onDown = (e) => this.onDown(e);
            document.addEventListener('pointerdown', this._onDown, true);
        },
        beforeDestroy() {
            document.removeEventListener('pointerdown', this._onDown, true);
            this.cleanup();
        },
        methods: {
            onDown(e) {
                if (this.open || (e.pointerType === 'mouse' && e.button !== 0)) return;
                const target = e.target;
                if (!target.closest || !target.closest(this.container) || target.closest(INTERACTIVE)) return;
                // 按住時間很短（0.1 秒），所以會點的東西都要排除：游標是手指的（自訂 @click 的文字/圖示）、按在捲軸上
                if (getComputedStyle(target).cursor === 'pointer') return;
                if (target.clientWidth && (e.offsetX > target.clientWidth || e.offsetY > target.clientHeight)) return;
                const sx = e.clientX, sy = e.clientY;
                const cancel = () => this.cleanup();
                const move = (ev) => { if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > MOVE_CANCEL_PX) cancel(); };
                this._pending = { move, cancel };
                window.addEventListener('pointermove', move, true);
                window.addEventListener('pointerup', cancel, true);
                window.addEventListener('pointercancel', cancel, true);
                this._timer = setTimeout(() => this.show(sx, sy), HOLD_MS);
            },
            show(x, y) {
                this.cleanupPending();
                // 左、上、下只需容納外圈；右側要容納第三圈（第三圈在右側 ±45°，垂直方向不會超出外圈）
                // 依目前視窗大小決定縮放：最多放大 MAX_SCALE，放不下就縮到剛好放得下
                const fitOf = (g) => Math.min((window.innerWidth - EDGE * 2) / (g.outer + (this.extra.length ? g.extra : g.outer)),
                    (window.innerHeight - EDGE * 2) / (g.outer * 2));
                this.compact = fitOf(GEO_FULL) < FULL_MIN_SCALE;
                const geo = this.geo, rRight = this.extra.length ? geo.extra : geo.outer;
                const k = this.scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, fitOf(geo)));
                const mx = this.geo.outer * k + EDGE, mr = rRight * k + EDGE, my = this.geo.outer * k + EDGE;
                this.cx = Math.min(Math.max(x, mx), window.innerWidth - mr);
                this.cy = Math.min(Math.max(y, my), window.innerHeight - my);
                this.hover = null;
                // 靠近畫面邊緣時圓環會往內移，游標不一定在圓心；所以開啟後游標沒移動超過 10px 前不選任何區塊，
                // 直接放開 = 取消（不會因為游標剛好壓在某個區塊上就跳過去）
                this.armed = false;
                this.ox = x; this.oy = y;
                this.open = true;
                document.body.classList.add('radial-open');
                this._move = (ev) => { this.track(ev.clientX, ev.clientY); if (ev.cancelable) ev.preventDefault(); };
                this._up = (ev) => { this.track(ev.clientX, ev.clientY); this.finish(true); ev.preventDefault(); ev.stopPropagation(); };
                this._key = (ev) => { if (ev.key === 'Escape') this.finish(false); };
                this._block = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
                this._touch = (ev) => { if (ev.cancelable) ev.preventDefault(); };
                window.addEventListener('pointermove', this._move, true);
                window.addEventListener('pointerup', this._up, true);
                window.addEventListener('pointercancel', this._up, true);
                window.addEventListener('keydown', this._key, true);
                window.addEventListener('contextmenu', this._block, true);
                window.addEventListener('touchmove', this._touch, { capture: true, passive: false });
            },
            pick(ring, deg) {
                if (!ring.step) return null;
                let rel = (deg - ring.start) % 360;
                if (rel < 0) rel += 360;
                if (rel >= ring.span) return null;
                const w = ring.slotMap[Math.floor(rel / ring.step)];
                return w && !w.empty ? w.id : null;
            },
            track(x, y) {
                if (!this.armed) {
                    if (Math.hypot(x - this.ox, y - this.oy) < ARM_PX) { this.hover = null; return; }
                    this.armed = true;
                }
                const dx = (x - this.cx) / this.scale, dy = (y - this.cy) / this.scale; // 換回未縮放的座標
                const dist = Math.hypot(dx, dy);
                if (dist < R_CENTER) { this.hover = null; return; }
                let deg = Math.atan2(dy, dx) * 180 / Math.PI + 90;
                if (deg < 0) deg += 360;
                if (dist <= this.geo.inner) { this.hover = this.pick(this.innerRing, deg); return; }
                // 外圈：先看第三圈的角度範圍（游標拉到更外面也算），不在範圍內才算外圈
                if (dist > this.geo.outer) {
                    const e = this.pick(this.extraRing, deg);
                    if (e) { this.hover = e; return; }
                }
                this.hover = this.pick(this.outerRing, deg);
            },
            finish(commit) {
                const id = commit ? this.hover : null;
                this.open = false;
                this.hover = null;
                this.cleanup();
                // 放開後瀏覽器還會送一次 click，吞掉避免點到圓環底下的東西
                const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); window.removeEventListener('click', swallow, true); };
                window.addEventListener('click', swallow, true);
                setTimeout(() => window.removeEventListener('click', swallow, true), 300);
                if (id) this.$emit('select', id);
            },
            cleanupPending() {
                clearTimeout(this._timer);
                if (this._pending) {
                    window.removeEventListener('pointermove', this._pending.move, true);
                    window.removeEventListener('pointerup', this._pending.cancel, true);
                    window.removeEventListener('pointercancel', this._pending.cancel, true);
                    this._pending = null;
                }
            },
            cleanup() {
                this.cleanupPending();
                document.body.classList.remove('radial-open');
                if (this._move) {
                    window.removeEventListener('pointermove', this._move, true);
                    window.removeEventListener('pointerup', this._up, true);
                    window.removeEventListener('pointercancel', this._up, true);
                    window.removeEventListener('keydown', this._key, true);
                    window.removeEventListener('contextmenu', this._block, true);
                    window.removeEventListener('touchmove', this._touch, { capture: true });
                    this._move = null;
                }
            },
        },
        template: `
<div v-if="open" class="radial-jump" :style="{ left: (cx - size * scale / 2) + 'px', top: (cy - size * scale / 2) + 'px', width: size * scale + 'px', height: size * scale + 'px' }">
  <svg :width="size * scale" :height="size * scale" :viewBox="(-size / 2) + ' ' + (-size / 2) + ' ' + size + ' ' + size">
    <!-- 先畫全部區塊底色，再把文字統一畫在最上層：不然後畫的相鄰區塊會蓋住前一格超出邊界的文字（例如佔兩格的靴子） -->
    <g v-for="w in extraRing.wedges" :key="'e' + w.key" class="rj-wedge rj-extra" :class="{ 'rj-hover': w.id && hover === w.id }"><path :d="w.path"></path></g>
    <g v-for="w in outerRing.wedges" v-if="!w.empty" :key="'o' + w.key" class="rj-wedge rj-outer" :class="{ 'rj-hover': w.id && hover === w.id }"><path :d="w.path"></path></g>
    <g v-for="w in innerRing.wedges" v-if="!w.empty" :key="'i' + w.key" class="rj-wedge" :class="{ 'rj-hover': w.id && hover === w.id }"><path :d="w.path"></path></g>
    <g v-for="w in labelWedges" :key="'t' + w.ring + w.key" class="rj-wedge rj-label" :class="[w.ringClass, { 'rj-hover': w.id && hover === w.id }]">
      <text v-for="(l, i) in w.lines" :key="i" :class="l.cls" :x="l.x" :y="l.y" text-anchor="middle" dominant-baseline="central">{{ l.text }}</text>
    </g>
    <g v-if="detailBox" class="rj-detail">
      <path :d="detailBox.path"></path>
      <text v-for="(l, i) in detailBox.lines" :key="'d' + i" :class="'rj-d-' + l.kind" x="0" :y="l.y" text-anchor="middle" dominant-baseline="central">{{ l.text }}</text>
    </g>
    <circle class="rj-center" :class="{ 'rj-center-cancel': !hover }" r="${R_CENTER}"></circle>
    <text class="rj-center-text" x="0" y="0" text-anchor="middle" dominant-baseline="central">{{ hoverLabel }}</text>
  </svg>
</div>`,
    });
})();

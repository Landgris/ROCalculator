/*
 * 圓環快速跳轉（radial menu）：在指定區域的空白處「左鍵按住」0.2 秒，以游標為中心跳出圓環，
 * 移到某個區塊上放開就觸發 select 事件；在中心放開或按 Esc 取消。手機長按同樣可用。
 *
 * 三圈：
 *   inner：一整圈
 *   outer：一整圈，跟 inner 同樣格數、逐格對齊（傳 null 代表該位置留空、不能選）
 *   extra：第三圈，只佔右側 1/4 圓（45°~135°），放其他項目
 *
 * 按在輸入框、下拉、按鈕、勾選框等可操作元件上不會觸發，避免影響原本的操作。
 *
 * 使用方式（見 index.html）：
 *   <radial-jump-menu container=".EquipBlock" :inner="[{id,label}]" :outer="[{id,label}|null]" :extra="[{id,label}]"
 *       :t="t" v-on:select="onJumpToEquipPart"></radial-jump-menu>
 */
(function () {
    const HOLD_MS = 200;
    const MOVE_CANCEL_PX = 8;
    const ARM_PX = 10;
    const R_CENTER = 46;     // 中心取消區半徑
    const R_INNER = 132;     // 內圈外緣
    const R_OUTER = 210;     // 外圈外緣
    const R_EXTRA = 282;     // 第三圈外緣
    const RING_GAP = 4;
    const GAP_DEG = 1.2;     // 區塊之間的縫
    const EXTRA_START = 45, EXTRA_SPAN = 90; // 第三圈：右側 1/4 圓
    const INTERACTIVE = 'input, textarea, select, button, a, label, [contenteditable], .el-select, .el-input, .el-input-number, '
        + '.el-button, .el-checkbox, .el-switch, .el-slider, .el-radio, .game-desc-window, .el-dialog';

    const rad = (deg) => (deg - 90) * Math.PI / 180; // 0 度在正上方，順時針
    const pt = (r, deg) => [Math.cos(rad(deg)) * r, Math.sin(rad(deg)) * r];

    function wedgePath(r0, r1, a0, a1) {
        const [x0, y0] = pt(r1, a0), [x1, y1] = pt(r1, a1), [x2, y2] = pt(r0, a1), [x3, y3] = pt(r0, a0);
        const large = a1 - a0 > 180 ? 1 : 0;
        return `M${x0} ${y0} A${r1} ${r1} 0 ${large} 1 ${x1} ${y1} L${x2} ${y2} A${r0} ${r0} 0 ${large} 0 ${x3} ${y3} Z`;
    }

    // 一圈的區塊：start = 第一格的起始角度，span = 這一圈佔的角度
    function ringLayout(items, r0, r1, start, span) {
        const n = items.length;
        if (!n) return { start, span, step: 0, wedges: [] };
        const step = span / n;
        const wedges = items.map((it, i) => {
            const a0 = start + i * step + GAP_DEG / 2, a1 = start + (i + 1) * step - GAP_DEG / 2;
            const [lx, ly] = pt((r0 + r1) / 2, start + (i + 0.5) * step);
            return { key: (it && it.id) || ('empty-' + i), id: it ? it.id : null, label: it ? it.label : '', empty: !it,
                path: wedgePath(r0, r1, a0, a1), lx, ly };
        });
        return { start, span, step, wedges };
    }

    Vue.component('radial-jump-menu', {
        props: {
            container: { type: String, required: true },   // 哪個區域內按住才觸發（CSS selector）
            inner: { type: Array, default: () => [] },
            outer: { type: Array, default: () => [] },
            extra: { type: Array, default: () => [] },
            t: { type: Function, required: true },
        },
        data() {
            return { open: false, cx: 0, cy: 0, hover: null, armed: false };
        },
        computed: {
            // 整圈的第一格置中在正上方
            innerRing() { const s = 360 / Math.max(this.inner.length, 1); return ringLayout(this.inner, R_CENTER + RING_GAP, R_INNER, -s / 2, 360); },
            outerRing() { const s = 360 / Math.max(this.outer.length, 1); return ringLayout(this.outer, R_INNER + RING_GAP, R_OUTER, -s / 2, 360); },
            extraRing() { return ringLayout(this.extra, R_OUTER + RING_GAP, R_EXTRA, EXTRA_START, EXTRA_SPAN); },
            hoverLabel() {
                const all = [...this.innerRing.wedges, ...this.outerRing.wedges, ...this.extraRing.wedges];
                const w = all.find(x => x.id && x.id === this.hover);
                return w ? w.label : this.t('ui.radial.cancel', '放開取消');
            },
            size() { return R_EXTRA * 2 + 8; },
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
                const mx = R_OUTER + 8, mr = (this.extra.length ? R_EXTRA : R_OUTER) + 8, my = R_OUTER + 8;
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
                const w = ring.wedges[Math.floor(rel / ring.step)];
                return w && !w.empty ? w.id : null;
            },
            track(x, y) {
                if (!this.armed) {
                    if (Math.hypot(x - this.ox, y - this.oy) < ARM_PX) { this.hover = null; return; }
                    this.armed = true;
                }
                const dx = x - this.cx, dy = y - this.cy;
                const dist = Math.hypot(dx, dy);
                if (dist < R_CENTER) { this.hover = null; return; }
                let deg = Math.atan2(dy, dx) * 180 / Math.PI + 90;
                if (deg < 0) deg += 360;
                if (dist <= R_INNER) { this.hover = this.pick(this.innerRing, deg); return; }
                // 外圈：先看第三圈的角度範圍（游標拉到更外面也算），不在範圍內才算外圈
                if (dist > R_OUTER) {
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
<div v-if="open" class="radial-jump" :style="{ left: (cx - size / 2) + 'px', top: (cy - size / 2) + 'px', width: size + 'px', height: size + 'px' }">
  <svg :width="size" :height="size" :viewBox="(-size / 2) + ' ' + (-size / 2) + ' ' + size + ' ' + size">
    <g v-for="w in extraRing.wedges" :key="'e' + w.key" class="rj-wedge rj-extra" :class="{ 'rj-hover': w.id && hover === w.id }">
      <path :d="w.path"></path>
      <text :x="w.lx" :y="w.ly" text-anchor="middle" dominant-baseline="central">{{ w.label }}</text>
    </g>
    <g v-for="w in outerRing.wedges" :key="'o' + w.key" class="rj-wedge rj-outer" :class="{ 'rj-hover': w.id && hover === w.id, 'rj-empty': w.empty }">
      <path :d="w.path"></path>
      <text v-if="!w.empty" :x="w.lx" :y="w.ly" text-anchor="middle" dominant-baseline="central">{{ w.label }}</text>
    </g>
    <g v-for="w in innerRing.wedges" :key="'i' + w.key" class="rj-wedge" :class="{ 'rj-hover': w.id && hover === w.id }">
      <path :d="w.path"></path>
      <text :x="w.lx" :y="w.ly" text-anchor="middle" dominant-baseline="central">{{ w.label }}</text>
    </g>
    <circle class="rj-center" :class="{ 'rj-center-cancel': !hover }" r="${R_CENTER}"></circle>
    <text class="rj-center-text" x="0" y="0" text-anchor="middle" dominant-baseline="central">{{ hoverLabel }}</text>
  </svg>
</div>`,
    });
})();

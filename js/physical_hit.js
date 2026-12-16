// 非暴擊物理命中，僅供結果面板使用。技能表依 data/grf/{zero,standard}/skilldescript.lua。
(function () {
    'use strict';
    const clamp = (v, min, max) => Math.max(min, Math.min(max, Number(v) || 0));
    const round = v => Math.round(v * 100) / 100;

    // 從當前版本的內建資料取規則，舊配置或自訂技能沿用效果 ID。
    function ruleFor(skills, id) {
        if (!id) return {};
        const base = id.split('(')[0];
        const entry = skills.find(x => x.skill.id === id) || skills.find(x => x.skill.id === base);
        return entry?.skill.hitRule || {};
    }

    function calculate({ hit, flee, guide, rule = {}, level, supportActive, bowLevel, doubleLevel }) {
        const lv = Math.trunc(clamp(level, 0, 10));
        const active = lv && (!rule.requires || supportActive) ? rule : {};
        const { ignoreFlee = false, unknown = false } = active;
        const flat = active.flatByLevel?.[lv - 1] ?? active.flat ?? (active.flatPerLevel || 0) * lv;
        const percent = active.percent ?? (active.percentPerLevel || 0) * lv;
        const raw = Number(hit) - Number(flee);
        const bow = clamp(bowLevel, 0, 10);
        const double = clamp(doubleLevel, 0, 10);
        // 固定 HIT 先加到差值，百分比補正套在命中機率，誘導只補剩餘 MISS。
        // https://irowiki.org/wiki/Sonic_Acceleration
        const rate = (extra, bonus) => Math.min(100, clamp(raw + extra, 5, 100) * (100 + bow) / 100 * (100 + bonus) / 100);
        const guided = chance => round(chance + (100 - chance) * clamp(guide, 0, 100) / 100);
        const normal = rate(0, 0);
        const skill = ignoreFlee ? 100 : rate(flat, percent);
        return {
            flat, percent, bow, double, unknown, ignoreFlee,
            base: clamp(raw, 5, 100), normal: guided(normal),
            doubleHit: guided(rate(0, double)),
            beforeGuide: unknown ? null : round(skill),
            final: unknown ? null : guided(skill)
        };
    }

    if (typeof module !== 'undefined' && module.exports) module.exports = { calculate, ruleFor };
    else window.PhysicalHit = { calculate, ruleFor };
})();

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import hit from '../js/physical_hit.js';

const readSkills = name => JSON.parse(readFileSync(new URL('../data/' + name, import.meta.url), 'utf8').trimStart());
const ro = readSkills('skills.json');
const zero = readSkills('skills_zero.json');
const all = [...ro, ...zero];
const calc = (id, level, options = {}) => hit.calculate({
    rule: hit.ruleFor(all, id), level, hit: 333, flee: 280, ...options
});

test('音投只在超音速投擲開啟時獲得 +90%，不影響普攻', () => {
    const boosted = calc('AS_SONICBLOW', 10, { supportActive: true });
    assert.equal(boosted.normal, 53);
    assert.equal(boosted.final, 100);
    assert.equal(calc('AS_SONICBLOW', 10).final, 53);
    assert.equal(calc('AS_SONICBLOW', 10, { supportActive: true, hit: 310 }).final, 57);
    assert.equal(calc('HN_MEGA_SONIC_BLOW', 10, { supportActive: true }).final, 53);
});

test('技能百分比按命中機率計算，誘導攻擊只補剩餘 MISS', () => {
    for (const id of ['SM_BASH', 'KN_PIERCE', 'RG_BACKSTAP']) {
        const value = calc(id, 10, { hit: 320, guide: 25 });
        assert.equal(value.normal, 55);
        assert.equal(value.beforeGuide, 60);
        assert.equal(value.final, 70);
        assert.equal(calc(id, 1, { hit: 320 }).final, 42);
    }
});

test('致命威脅的第六級無補正，固定 HIT 在上下限之前加減', () => {
    const levels = Array.from({ length: 10 }, (_, i) => calc('SC_FATALMENACE', i+1).final);
    assert.deepEqual(levels, [23,28,33,38,43,53,58,63,68,73]);
    assert.equal(calc('SC_FATALMENACE', 1, { hit: 390 }).final, 80);
    assert.equal(calc('PA_SHIELDCHAIN', 1, { hit: 260 }).final, 5);
    assert.equal(calc('PA_SHIELDCHAIN', 5).final, 73);
    assert.equal(calc('LG_BANISHINGPOINT', 10).final, 83);
});

test('蒼鷹之眼與二刀連擊限定適用攻擊，未知補正不報假數值', () => {
    const dagger = calc('SM_BASH', 10, { hit: 320, doubleLevel: 10 });
    assert.equal(dagger.normal, 40);
    assert.equal(dagger.doubleHit, 44);
    assert.equal(dagger.final, 60);
    assert.equal(calc('AC_DOUBLE', 10, { bowLevel: 10, hit: 320 }).final, 44);
    assert.equal(calc('RK_SONICWAVE', 10).final, null);
    assert.equal(calc('AC_DOUBLE', 10, { guide: 120 }).final, 100);
});

test('兩版本必中只略過技能命中檢查，不改變普攻與誘導', () => {
    for (const [db, ids] of [
        [ro, ['MO_EXTREMITYFIST', 'MO_EXTREMITYFIST(over5)', 'GN_CARTCANNON', 'NC_ARMSCANNON', 'CR_ACIDDEMONSTRATION', 'KO_BAKURETSU', 'RK_DRAGONBREATH']],
        [zero, ['MO_EXTREMITYFIST', 'PA_SACRIFICE', 'CR_ACIDDEMONSTRATION']]
    ]) {
        for (const id of ids) {
            const rule = hit.ruleFor(db, id);
            const result = hit.calculate({ rule, level: 1, hit: 200, flee: 900, guide: 20 });
            assert.equal(result.ignoreFlee, true, id);
            assert.equal(result.normal, 24, id);
            assert.equal(result.beforeGuide, 100, id);
            assert.equal(result.final, 100, id);
        }
    }
});

test('名稱相近的技能不套用必中，括號變體沿用自己的設定', () => {
    for (const id of ['LG_CANNONSPEAR', 'DK_DRAGONIC_BREATH', 'AM_ACIDTERROR', 'SR_TIGERCANNON']) {
        assert.equal(calc(id, 5).final, 53);
    }
    assert.equal(calc('SC_FATALMENACE(ex)', 1).final, 23);
    assert.equal(calc('MO_EXTREMITYFIST(custom)', 5).final, 100);
    assert.equal(hit.ruleFor(zero, 'NC_ARMSCANNON').ignoreFlee, undefined);
});

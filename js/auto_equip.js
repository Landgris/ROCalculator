/*
 * 自動配裝（Auto Equip）——試算引擎。
 *
 * 做法：搜尋在瀏覽器跑，直接沿用計算機本身的流程（onOption → BuildCompute*Input），
 * 所以試算結果跟手動換裝後畫面上的數字一致；Worker 只負責批次計算：
 *   1. /compute-equip-batch：多組裝備的效果（部位結果在同一批內快取）
 *   2. 套用每組的裝備效果、跑一次 onOption()，收集傷害／ASPD 公式輸入（不打網路、不存檔、不動面板）
 *   3. /compute-batch：多組傷害＋ASPD
 *   4. 逐組還原當時的狀態，套 ASPD → ComputeCastDelay → 套傷害結果 → currentDamageMetrics()（跟快速比較同一套主指標）
 *
 * 試算期間在 Vue instance 上暫時換掉會打網路／存檔／開關面板的方法，end() 時換回並還原裝備、重新正常計算一次。
 *
 *   const trial = new AutoEquip.Trial(window.evue);
 *   trial.begin();
 *   const out = await trial.evaluate([{ 0: { id: 1101, refine: 12, grade: 0, slots: [0,0,0,0] } }, ...]);
 *   await trial.end();
 *
 * combo = { 部位 index: gameItem }：只寫要換的部位，其他部位維持開始時的裝備；gameItem 為 null = 清空該部位。
 * 目前支援的傷害類型：0 物理、1 魔法（含 WL_CHAINLIGHTNING 4 段）。
 */
(function (global) {
    'use strict';

    // 試算引擎在 js/equip_trial.js（裝備差異預覽也用）
    const { Trial, TrialRequestError, SUPPORTED_DAMAGE_TYPES, emptyItem, cloneItem, itemOnly, affixIndexOf, writeAffix, readAffix, postJSON } = global.EquipTrial;

    // ================= 候選 =================

    // 搜尋的部位（equipspartlist index）；石碑、寵物不動
    const SEARCH_PARTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 36, 37, 38, 39, 40, 11, 33, 34, 35];
    const COSTUME_PARTS = [11, 33, 34, 35];
    const fixedCostumes = () => Object.fromEntries(COSTUME_PARTS.map(pi => [pi, true]));
    const SHADOW_PARTS = [10, 36, 37, 38, 39, 40];
    const KEY_PARTS = [0, 5, 2]; // 至少鎖 1 件：武器、衣服、頭上
    // 精煉：一般 = 設定的最大精煉值（預設 +12）；影子、飾品說明寫「可精煉」的 = 最多 +10；頭中/頭下、其他飾品、服飾不精煉
    const ACC_REFINABLE = /(^|[^不])可精煉|can be refined|\brefinable/i;
    const ACC_NOT_REFINABLE = /cannot be refined|not refinable|nor refinable|non-refinable|unrefinable/i;
    function refineFor(pi, lines, max) {
        max = Number.isFinite(max) ? max : 12;
        if (SHADOW_PARTS.includes(pi)) return Math.min(max, 10);
        if ([0, 1, 2, 5, 6, 7].includes(pi)) return max;
        if (pi === 8 || pi === 9) {
            const t = (lines || []).join(' ').replace(/\^[0-9a-fA-F]{6}/g, '');
            return ACC_REFINABLE.test(t) && !ACC_NOT_REFINABLE.test(t) ? Math.min(max, 10) : 0;
        }
        return 0;
    }
    // 預設排除用的 MVP 魔物名稱（道具資料沒有 MVP 標記，用名稱比對）：卡片 = 名稱 + 「卡片」；寵物蛋 = 名稱開頭、含「蛋」（含飼養戒指的寵物蛋附魔）
    const MVP_MONSTERS = ['虎王', '蜂后', '獸人酋長', '海盜之王', '獸人英雄', '巴風特', '法老王', '黑暗之王', '古埃及王', '元靈武士', '塔奧群卡',
        '烏龜將軍', '卡崙', '墨蛇君', 'RSX-0806', '白素貞', '嗒妮小姐', '迪塔勒泰晤勒斯', '貝思波', '闇答萊屍', '墮落根莖', '黃金蟲', '蟻后', '死靈',
        '月夜貓', '俄塞里斯', '皮里恩', '巴基力 蘭特克力斯', '雷吉麗芙', '英格麗', '骷髏迪塔勒泰晤勒斯', '珍妮佛', '伊莉莎白', '超異小丑', '吉克勞斯甲蟲', '闇●超魔導師 凱特莉娜', '闇●神射手 迪文', '闇●十字刺客 艾勒梅斯', '闇●騎士領主 賽依連'];
    const RARE_ITEMS = ['史雷普尼爾之靴', '女神頸鏈', '雷神之錘', '雷神腰帶']; // 稀有裝備
    const MVP_PRESETS = {
        card: (name) => MVP_MONSTERS.some(m => name === m + '卡片'),
        egg: (name) => /蛋/.test(name) && MVP_MONSTERS.some(m => name.startsWith(m)),
        rare: (name) => RARE_ITEMS.includes(name),
    };
    // 雙持：刺客系副手可拿短劍/單手劍/單手斧；忍者系短劍
    const DUAL_WIELD = { GX: /^(短劍|單手劍|劍|單手斧)$/, KO: /^短劍$/, OB: /^短劍$/ };
    // 可裝備職業：說明「裝備 :」行出現的職業名稱（各職業的轉職路線）
    const JOB_LINEAGE = {
        RK: ['劍士', '騎士'], RG: ['劍士', '十字軍'], GX: ['盜賊', '刺客'], SC: ['盜賊', '流氓', '神行太保'],
        AB: ['服事', '祭司', '神官'], SU: ['服事', '武僧', '武術宗師'], RA: ['弓箭手', '獵人', '神射手'],
        MI: ['弓箭手', '吟遊詩人', '詩人', '搞笑藝人'], WA: ['弓箭手', '舞孃', '冷豔舞姬'], WL: ['魔法師', '巫師', '超魔導師'],
        SO: ['魔法師', '賢者', '智者'], ME: ['商人', '鐵匠', '神工匠'], GE: ['商人', '鍊金術師', '煉金術師', '創造者'],
        KO: ['忍者'], OB: ['忍者'], RE: ['神槍手', '反叛者'], SE: ['跆拳', '武道家', '拳聖'], SL: ['跆拳', '武道家', '悟靈士', '靈媒'],
        SUM: ['召喚師', '喵族'], SN: ['初學者'],
    };
    // 正式服說明常只列三轉或四轉名稱。Zero 沿用原本的職業判斷。
    const RO_CLASSES = {
        RK: ['盧恩龍爵'], RG: ['皇家禁衛隊', '皇家禁衛軍', '帝國聖衛軍'],
        GX: ['十字斬首者', '十字影武'], SC: ['魅影追蹤者', '深淵追跡者'],
        AB: ['大主教', '樞機主教'], SU: ['修羅', '聖裁者'], RA: ['遊俠', '風鷹狩獵者'],
        MI: ['宮廷樂師', '天籟頌者'], WA: ['浪姬舞者', '樂之舞靈'],
        WL: ['咒術士', '禁咒魔導士'], SO: ['妖術師', '元素支配者'],
        ME: ['機械工匠', '機甲神匠'], GE: ['基因學者', '生命締造者'],
        KO: ['影狼', '日影忍者', '流浪忍者'], OB: ['朧', '月影忍者', '疾風忍者'],
        RE: ['叛亂者', '夜行使'], SE: ['拳皇', '天帝'], SL: ['獵靈士', '契靈士'],
        SUM: ['魂靈師'], SN: ['超級初心者', '終極初學者'], DR: ['德魯伊', 'Druid', 'Karnos', 'Alitea'],
    };
    const cleanLine = (s) => String(s).replace(/<NAVI>.*?<\/NAVI>/g, '').replace(/\^[0-9a-fA-F]{6}/g, '').trim();
    function canEquip(classid, lines, version) {
        // 「裝備 :」／「裝載 :」／全形「︰」都有；完全沒寫的多半是拿不到的道具（例：1599 聖錘 十字星），不列入
        const re = /^(裝備|裝載)\s*[:：︰]\s*/;
        const l = (lines || []).map(cleanLine).find(x => re.test(x));
        if (!l) return false;
        const t = l.replace(re, '');
        if (/全職業|所有職業|2轉以上/.test(t)) {
            if (classid === 'SN' && /初學者(以外|除外)|除了初學者/.test(t)) return false;
            if (classid === 'SUM' && /召喚師/.test(t)) return false;
            return true;
        }
        if (version === 'twro') {
            if ((RO_CLASSES[classid] || []).some(k => t.includes(k))) return true;
            if (/四轉及二轉上位擴充職業/.test(t)) return classid !== 'DR';
            // 忍者是兩條分支的共用名稱，不能用子字串誤配專屬職業。
            if (classid === 'KO' || classid === 'OB') return /忍者/.test(t.replace(/(?:流浪|疾風|日影|月影)忍者/g, ''));
        }
        return (JOB_LINEAGE[classid] || []).some(k => t.includes(k));
    }
    const seriesOf = (lines) => { const m = (lines || []).map(cleanLine).join(' ').match(/系列\s*[:：]\s*([^\s]+)/); return m ? m[1] : ''; };
    const isTwoHandRow = (r) => r[2].includes(4) && !r[2].includes(3);
    const ESSENCE_LV1 = /精髓.*(1Lv|Lv\.?1)\s*$/i;

    // 取自各組送出的公式輸入（已套目標與技能），僅作候選選擇，不改 Worker 的傷害。
    function makeDamageProfile(skill) {
        const magic = Number(skill.DamageTypeIdx) === 1;
        const refs = new Set(String(skill.formula || '').match(/\b(?:CHP|CSP|MHP|MSP|STR|AGI|VIT|INT|DEX|LUK|POW|STA|WIS|SPL|CON|CRT)\b/gi)?.map(x => x.toUpperCase()) || []);
        const noHit = new Set(['HT_LANDMINE', 'HT_BLASTMIN', 'HT_CLAYMORETRAP', 'HT_BLITZBEAT',
            'RK_DRAGONBREATH', 'SR_TIGERCANNON', 'SR_TIGERCANNON(ex)', 'IQ_THIRD_FLAME_BOMB',
            'DK_DRAGONIC_BREATH', 'DK_DRAGONIC_BREATH(ex)']);
        const pct = n => Math.log(Math.max(0.01, 1 + (Number(n) || 0) / 100));
        const mean = (raw, key) => (Number(raw[key + '_min']) + Number(raw[key + '_max'])) / 2;
        return (run, raw, metrics) => {
            const input = magic ? run.matk : run.atk;
            if (!input || !input.attritube || !raw) return null;
            const { attritube: a, option: opt = {}, skill: sk = skill, status = {}, status_total: stats = {} } = input;
            const factors = { skill: pct(opt.EquipSkillAddDamage) };
            const resources = {};
            let rearShare = 1, branchScale = 0;
            for (const key of refs) {
                const field = key === 'CHP' ? 'HP' : key === 'CSP' ? 'SP' : key;
                resources[key] = Number(stats[field] ?? status[field]) || 0;
            }
            const rate = Number(opt.SkillPercent) || 0;
            if (rate > 0) factors.rate = Math.log(rate);
            if (magic) {
                for (const key of ['MATKP', 'SMATK', 'RaceMatkPercent', 'SizeMatkPercent', 'LevelMatkPercent',
                    'MonsterMatkPercent', 'ElementalMatkPercent', 'ElementalMagicPercent']) factors[key] = pct(a[key]);
            } else {
                // 估算後段在合併後所佔比例。ATK% 走額外分支，不乘種族、體型等加成。
                const total = mean(raw, 'atkc5'), rear = mean(raw, 'atkc4');
                const element = Number(input.skilloption?.ElementalPercent ?? 100) / 100;
                const weight = total > 0 && Number.isFinite(rear) ? Math.max(0, Math.min(1, rear * element / total)) : 0;
                const equip = mean(raw, 'atkequip'), branch = mean(raw, 'atkbranch');
                const share = equip + branch > 0 ? Math.max(0, Math.min(1, equip / (equip + branch))) : 1;
                rearShare = weight * share;
                for (const key of ['RaceAtkPercent', 'SizeAtkPercent', 'ElementalAtkPercent', 'LevelAtkPercent',
                    'MonsterAtkPercent', ...(sk.ranged ? ['WeaponRangedDamagePercent'] : [])]) factors[key] = pct(a[key]);
                // 固定基準下比較 ATK% 的額外分支，避免種族增傷變動被算進 ATK%。
                const weapon = mean(raw, 'weaponatk');
                factors.branch = pct(a.ATKP);
                branchScale = equip > 0 && weapon > 0 ? weapon / equip : 0;
                factors.range = pct(sk.ranged ? a.RNGDP : a.MELDP);
                factors.patk = pct(a.PATK);
                const chance = sk.critical ? Math.min(1, Math.max(0, (Number(metrics.skillCrit) || 0) / 100)) : 0;
                factors.crit = chance * pct(Number(a.CRIDP) / 2);
                factors.hit = noHit.has(sk.id) ? 0 : (1 - chance) * pct(a.HITAtkDP);
            }
            // 使用伺服器回傳的防禦倍率。半無視等沒有倍率的分支僅保留穿透方向。
            const ignored = magic ? opt.IgnoreMDEF : opt.IgnoreDEF;
            if (!ignored) {
                const multiplier = Number(magic ? raw.enemymdef : raw.enemydef);
                const pierce = Math.min(100, Number(magic ? a.BYPASSMDEF : a.BYPASSDEF) || 0);
                if (multiplier > 0 || pierce >= 100) factors.def = multiplier > 0 ? Math.log(multiplier / 100) : 0;
                resources.pierce = pierce;
            }
            return { factors, resources, rearShare, branchScale };
        };
    }

    const rearKeys = new Set(['RaceAtkPercent', 'SizeAtkPercent', 'ElementalAtkPercent', 'LevelAtkPercent',
        'MonsterAtkPercent', 'WeaponRangedDamagePercent']);
    // 同一輪用同一基準的前後段比例，避免僅改動前 ATK 就把其他乘區全視為變動。
    function factorDelta(p, base, key) {
        const value = p.factors[key], before = base.factors[key];
        if (value == null || before == null) return 0;
        if (key === 'branch') return base.rearShare * base.branchScale * (Math.exp(value) - Math.exp(before));
        return (value - before) * (rearKeys.has(key) ? base.rearShare : 1);
    }

    function hasNewPotential(profile, base) {
        if (!profile || !base) return false;
        const { boost, reserve } = marginal(profile, base);
        return boost > 0 || reserve > 0;
    }

    // 不同乘區使用對數差比較相對提升。保留兩種方向，讓單換暫時吃虧的裝備有配對機會。
    function marginal(profile, base) {
        if (!profile || !base) return { boost: 0, reserve: 0 };
        let boost = 0, reserve = 0;
        for (const k in profile.factors) {
            const change = factorDelta(profile, base, k);
            boost += Math.max(0, change);
            if (k === 'rate' || k === 'def') reserve = Math.max(reserve, change);
        }
        for (const k in profile.resources) {
            const before = base.resources[k] || 0;
            reserve = Math.max(reserve, (profile.resources[k] - before) / Math.max(k === 'pierce' ? 100 : 1, Math.abs(before)));
        }
        return { boost, reserve };
    }

    // 以目前第一名重新計算邊際效益。先取各部位各方向的代表，再找互補或一起跨門檻的配對。
    function multiplierPlans(best, changes) {
        if (!best.profile) return [];
        const base = best.profile, groups = new Map();
        for (const move of changes) {
            const p = move.r.profile;
            if (!p) continue;
            const { boost, reserve } = marginal(p, base);
            if (!(boost > 0 || reserve > 0)) continue;
            const byAxis = groups.get(move.part) || new Map();
            groups.set(move.part, byAxis);
            for (const type of ['factors', 'resources']) for (const key in p[type]) {
                const delta = p[type][key] - base[type][key];
                if (!(delta > 0)) continue;
                const old = byAxis.get(key);
                if (!old || delta > old.delta || (delta === old.delta && move.r.score > old.move.r.score)) {
                    byAxis.set(key, { delta, move });
                }
            }
        }
        const reps = Array.from(groups.values(), g => [...new Set(Array.from(g.values(), v => v.move))]);
        const plans = [];
        for (let i = 0; i < reps.length; i++) for (let j = i + 1; j < reps.length; j++) {
            for (const a of reps[i]) for (const b of reps[j]) {
                const x = a.r.profile, y = b.r.profile;
                let balance = 0, threshold = 0;
                for (const key in base.factors) {
                    const dx = factorDelta(x, base, key), dy = factorDelta(y, base, key);
                    if (dx * dy < 0) balance += Math.min(Math.abs(dx), Math.abs(dy)) ** 2;
                }
                for (const key in base.resources) {
                    const v = base.resources[key], dx = x.resources[key] - v, dy = y.resources[key] - v;
                    if (dx > 0 && dy > 0) threshold = Math.max(threshold, Math.min(dx, dy) / Math.max(1, Math.abs(v)));
                }
                if (!balance && !threshold) continue;
                const relative = r => Math.max(0.001, r.value / Math.max(1, best.value));
                const merit = Math.log(relative(a.r)) + Math.log(relative(b.r)) + balance + threshold;
                plans.push({ a, b, merit });
            }
        }
        return plans.sort((a, b) => b.merit - a.merit);
    }

    // ================= 搜尋 =================

    // 預篩保留數：分數前幾名 + 乘區或技能候選至多 2 個。實測（RK 重擊／WL 火箭術 DPS／RA 狙擊）6/4/6 與 4/3/5 最佳結果相同、後者快約 25%；
    // 3/2/4 狙擊會掉、也沒有比較快
    const DEFAULTS = { topItems: 4, topSlots: 3, beam: 5, rounds: 6, polish: 10, refine: 5, results: 100, minorDiff: 2, maxRefine: 12 }; // 結果一律留 100 組，介面切換顯示 10／20／50／100

    // 只存在目前頁面，同一角色保留最近一個計算環境。換版、換角色、快照缺失時安全失效。
    const sessions = new WeakMap();
    const MAX_TRIALS = 8000, MAX_SET_BATCHES = 64;
    function remember(map, key, value, limit) {
        if (map.has(key)) map.delete(key);
        map.set(key, value);
        if (map.size > limit) map.delete(map.keys().next().value);
    }
    async function openSession(vm, version, desc, aspdCap, stop) {
        const url = vm.apiBaseUrl;
        const old = sessions.get(vm);
        const prior = old && old.url === url && old.version === version ? old : null;
        const reply = await postJSON(url + '/slot-pool', { version, ifRevision: prior?.revision }, stop);
        const revision = reply.revision;
        const same = !!(revision && prior && revision === prior.revision);
        const pool = same && reply.unchanged ? prior.pool : reply.pool;
        if (!pool) throw new Error('無法確認配裝資料版本，請重新整理頁面');
        const store = same ? prior : { url, version, revision, pool, sets: new Map() };
        if (!revision) {
            sessions.delete(vm);
            return { pool, sets: store.sets };
        }
        sessions.set(vm, store);
        let key;
        try {
            if (vm.buildAllSetSnapshot && !vm.anyDamageApiLoading && !vm.gameEquipLoading) {
                // 不包含本次的排名、最低條件、排除與鎖定。這些條件在取用時重新檢查。
                // 初始空格是 null，Trial.end 還原後可能是空道具。只在快照中正規化，不改角色。
                const snapshot = vm.buildAllSetSnapshot();
                const equip = snapshot.Equip?.map(p => p && !p.gameItem ? { ...p, gameItem: emptyItem() } : p);
                key = JSON.stringify([{ ...snapshot, Equip: equip }, vm.buildGameEquipRequest(), vm.Consent,
                    vm.gameDataDates, vm.settings, vm.isZeroMode, vm.zeroRegion, aspdCap,
                    vm.DefaultDB_SupportSkill?.filter(x => x?.skill?.active).map(x => x.skill)]);
            }
        } catch (err) {
            console.warn('[auto-equip] 無法建立快照，本次不共用試算');
        }
        if (!key) {
            store.context = null;
            return { pool, sets: store.sets };
        }
        const oldContext = store.context;
        if (!oldContext || key !== oldContext.key || vm.gameItemNames !== oldContext.names || desc !== oldContext.desc) {
            store.context = { key, names: vm.gameItemNames, desc, values: new Map(), seeds: [] };
        }
        return { pool, sets: store.sets, context: store.context };
    }

    /*
     * opt: { target: 'damage'|'dps', deep: bool（深度搜尋：多試 3 件組合）, lockItem: {pi: bool}, lockHole: {pi: [bool×4]},
     *        lockAffix: {pi: [bool×5]}（詞條第幾條鎖住，要裝備也鎖住才有效）, exclude: [道具 id],
     *        minStats: { hp, flee, aspd, hit, cri }（最低值，沒開的給 null）,
     *        onProgress(phase, done, total), shouldStop() }
     * exclude：不列入候選的裝備／卡片／附魔／服飾石；目前身上有、又沒鎖住的，從起點就拿掉
     * 回傳 { base, results: [{ state, score, metrics }], evaluated }
     */
    // 只按整欄出現率過濾，保留空陣列使第五欄和鎖定索引不位移。
    function affixPolicy(options, skipRare, limit) {
        const { items = {}, pools = {}, lineChance = {}, minRefine = {} } = options || {};
        const rare = (name, k) => {
            const rate = lineChance[name]?.[k];
            return rate === 0 || (skipRare && Number.isFinite(rate) && rate < 100 && rate <= limit);
        };
        const usable = {};
        for (const [name, lines] of Object.entries(pools)) {
            usable[name] = lines.map((line, k) => {
                if (rare(name, k)) return [];
                // 同一欄多個機率區間只試同效果最大值一次。機率不參與評分。
                const unique = new Map();
                for (const op of line) unique.set(JSON.stringify([op.id, op.target, op.max]), op);
                return [...unique.values()];
            });
        }
        const available = (id, refine) => (items[id] || []).filter(n => usable[n] && (minRefine[n] || 0) <= refine);
        return { pools: usable, available, rare };
    }
    function prioritize(ids, current, hasPool, quick, rank) {
        const primary = [], fallback = [];
        for (const id of ids) (hasPool(id) ? primary : fallback).push(id);
        if (!primary.length) return ids;
        if (!quick) return primary.concat(fallback);
        // 只縮減有詞條池的部位。保留目前裝備與其他可升階、新道具供比較。
        const scores = new Map(fallback.map(id => [id, rank(id)]));
        fallback.sort((a,b) => Number(b === current) - Number(a === current) ||
            scores.get(b) - scores.get(a) || b - a);
        return primary.concat(fallback.slice(0, 24));
    }

    async function search(vm, opt) {
        const o = Object.assign({}, DEFAULTS, opt || {});
        const lockItem = Object.assign({}, o.lockItem, fixedCostumes()), lockHole = o.lockHole || {}, lockAffix = o.lockAffix || {};
        const excluded = new Set((o.exclude || []).map(Number));
        const classid = vm.status.classid;
        const version = vm.gameEquipVersion;
        // 攻速上限（秒7 不受上限，跟 EffectiveAspd 一樣）：速度改善只算實際生效的 ASPD
        const aspdCap = vm.IsConsumableActive && vm.IsConsumableActive(777777) ? Infinity : vm.AspdCap();
        const stop = () => !!(o.shouldStop && o.shouldStop());
        const desc = await vm.loadGameItemDesc();
        const { pool, sets: setCache, context } = await openSession(vm, version, desc, aspdCap, stop);
        const rows = vm.gameItemNames.filter(r => r[5] !== 1);
        const rowOf = new Map(vm.gameItemNames.map(r => [r[0], r]));
        const nameOf = (id) => (rowOf.get(id) || [0, '#' + id])[1];
        const progress = (phase, done, total) => o.onProgress && o.onProgress(phase, done, total);

        // ----- 基準狀態 -----
        const base = {};
        for (const pi of SEARCH_PARTS) base[pi] = cloneItem(vm.equipspartlist[pi] && vm.equipspartlist[pi].gameItem);
        const affixSig = (a) => (Array.isArray(a) ? a.map(x => (x ? x.id + '/' + (x.targetId || '') + '/' + x.value + '/' + Number(!!x.off) : '-')).join(';') : 'base');
        const sigOf = (s) => SEARCH_PARTS.map(pi => { const g = s[pi]; return g.id + ':' + g.refine + ':' + g.grade + ':' + g.slots.join(',') + ':' + affixSig(g.affix); }).join('|');
        // ----- 詞條 -----
        // 詞條池（random-options.json）：items 裝備 id → 池名（多個 = 擇一）；pools 池名 → 每一條的候選 {name, id, target, min, max}
        const ro = version === 'twro';
        // 暫不考慮被侵蝕武器。沿用排除機制，已鎖定的現有裝備保留。
        if (ro) for (const row of rows) {
            if (row[2].includes(4) && /^被侵蝕的/.test(row[1])) excluded.add(row[0]);
        }
        // 只限制正式服可替換的本體。武器與盾牌共用副手，依道具可用部位判定。
        const levelCache = new Map();
        const levelAllowed = (pi, id) => {
            if (!ro || !id || lockItem[pi] || ![0, 1, 2, 5, 6, 7].includes(pi)) return true;
            if (levelCache.has(id)) return levelCache.get(id);
            const weapon = pi === 0 || (pi === 1 && rowOf.get(id)?.[2].includes(4));
            const pattern = weapon ? /^武器等級\s*[:：︰]\s*5$/ : /^防具等級\s*[:：︰]\s*2$/;
            const ok = (desc[id] || []).some(line => pattern.test(cleanLine(line)));
            levelCache.set(id, ok);
            return ok;
        };
        const quick = ro && !!o.quickAffix;
        const skipRare = (ro || version === 'twroz') && o.skipRare !== false;
        const limit = Math.min(100, Math.max(0, Number(o.rareLimit ?? 30)));
        const policyKey = JSON.stringify([quick, skipRare, limit, quick && o.exclude, quick && lockItem, quick && lockHole]);
        const policy = affixPolicy(pool.options, skipRare, limit);
        // 快速模式只用道具說明挑選備選，最終排名仍用實際試算。
        function fallbackRank(id) {
            const text = (desc[id] || []).map(cleanLine).join(' ');
            const magic = Number(vm.skill.DamageTypeIdx) === 1;
            const related = magic ? /S[.]?MATK|MATK|魔法傷害|SPL/gi : /P[.]?ATK|(?:^|[^M])ATK|物理傷害|POW/gi;
            const specific = vm.skill.name && text.includes(vm.skill.name.split('(')[0]);
            const slots = Object.keys(pool.items?.[id]?.slots || {}).length;
            return (specific ? 20 : 0) + (rowOf.get(id)?.[3] === 1 ? 6 : 0) +
                Math.min(3, slots) * 2 + Math.min(10, (text.match(related) || []).length);
        }
        const optPools = policy.pools;
        // 只排除確定不對應目前魔物的候選。施法屬性可能隨配裝變更，仍保留。
        if (ro && vm.enemyattribute) {
            const e = vm.enemyattribute;
            const targets = { race: e.race, size: e.size, level: e.leveltype, element: e.elemental };
            for (const lines of Object.values(optPools)) lines.forEach((line, i) => {
                lines[i] = line.filter(op => {
                    if (!op.target || op.id === 'ElementalMagicPercent') return true;
                    const [kind, id] = op.target.split(':');
                    const value = targets[kind];
                    return value == null || value === '' || Number(value) === Number(id);
                });
            });
        }
        const available = (pi, id) => COSTUME_PARTS.includes(pi) ? [] : policy.available(id,
            lockItem[pi] ? base[pi].refine : refineFor(pi, desc[id], Number(o.maxRefine)));
        const poolsOf = (pi, id) => available(pi, id).filter(n => optPools[n].some(line => line.length));
        const baseAffix = {};
        for (const pi of SEARCH_PARTS) baseAffix[pi] = readAffix(vm, pi);
        // 第 k 條詞條鎖住：只有裝備也鎖住時有效（介面規定），保留頁面上原本那一條
        const affixLocked = (pi, itemId, k) => !!(lockItem[pi] && itemId === base[pi].id && lockAffix[pi] && lockAffix[pi][k]);
        const optEntry = (o) => ({ id: o.id, targetId: o.target || null, value: o.max }); // 一律取最大值
        const holeLocked = (pi, h) => !!(lockHole[pi] && lockHole[pi][h]);
        // 這個洞在這件裝備上要不要保留原本的東西：
        // 正式服部分服飾有 GRF 明列的多洞附魔；其他服飾沿用第 1 洞石頭。
        const costumeTable = id => version === 'twro' && pool.items[id]?.slots;
        const holeFixed = (pi, itemId, h) => COSTUME_PARTS.includes(pi)
            ? holeLocked(pi, h) || (costumeTable(itemId) ? !costumeTable(itemId)[h] : h !== 0)
            : holeLocked(pi, h) && (h === 0 || itemId === base[pi].id);
        // 排除清單裡、又沒鎖住的：裝備換成空、洞清空。搜尋從這個起點開始，結果也不會再出現
        const keptByLock = (s, pi, h) => (h == null ? !!lockItem[pi] : holeFixed(pi, s[pi].id, h));
        const hasExcluded = (s) => SEARCH_PARTS.some(pi => !levelAllowed(pi, s[pi].id)
            || (sanitized[pi] && s[pi].id === base[pi].id && !s[pi].affix) || (excluded.has(s[pi].id) && !keptByLock(s, pi) && !COSTUME_PARTS.includes(pi))
            || s[pi].slots.some((id, h) => excluded.has(id) && !keptByLock(s, pi, h)));
        // 保留畫面基準作比較。僅搜尋起點排除現有未鎖、確定為低機率的欄。
        const sanitized = {};
        if (skipRare) for (const pi of SEARCH_PARTS) {
            const id = base[pi].id, pools = available(pi, id);
            const clean = baseAffix[pi].map((op,k) => {
                if (!op || affixLocked(pi, id, k)) return op;
                const sources = pools.filter(n => optPools[n][k]);
                return sources.length && sources.every(n => policy.rare(n, k)) ? null : op;
            });
            if (clean.some((op,k) => op !== baseAffix[pi][k])) sanitized[pi] = clean;
        }
        const start = {};
        for (const pi of SEARCH_PARTS) {
            let g = cloneItem(base[pi]);
            if (!levelAllowed(pi, g.id)) g = { ...emptyItem(), affix: [] };
            else if (excluded.has(g.id) && !lockItem[pi] && !COSTUME_PARTS.includes(pi)) g = emptyItem();
            // 沒鎖住的裝備精煉改成設定值（跟換上的裝備一樣）；鎖住的維持頁面上的精煉
            if (g.id && !lockItem[pi]) g.refine = refineFor(pi, desc[g.id], Number(o.maxRefine));
            g.slots = g.slots.map((id, h) => (excluded.has(id) && !holeFixed(pi, g.id, h) ? 0 : id));
            if (g.id && sanitized[pi]) g.affix = sanitized[pi].slice();
            start[pi] = g;
        }

        // 舊配裝僅當作額外起點，不跳過正常預篩。重新確認鎖定、排除、詞條與精煉。
        const searchKey = JSON.stringify([o.target, !!o.deep, o.minStats, Number(o.maxRefine),
            lockItem, lockHole, lockAffix, [...excluded].sort((a, b) => a - b)]);
        function compatible(s) {
            if (hasExcluded(s)) return false;
            for (const pi of SEARCH_PARTS) {
                const g = s[pi], original = base[pi];
                if (lockItem[pi] && (g.id !== original.id || g.refine !== original.refine || g.grade !== original.grade)) return false;
                if (!lockItem[pi] && g.id && g.refine !== refineFor(pi, desc[g.id], Number(o.maxRefine))) return false;
                if (g.slots.some((id, h) => holeFixed(pi, g.id, h) && id !== original.slots[h])) return false;
                if (g.affix && (lockAffix[pi] || []).some((locked, k) => locked && lockItem[pi] &&
                    JSON.stringify(g.affix[k] || null) !== JSON.stringify(baseAffix[pi][k] || null))) return false;
            }
            return true;
        }
        // 完全相同的搜尋維持同一批起點，避免第二次失去從一般模式帶入的最佳組合。
        const warm = context && context.policyKey === policyKey && context.refine === Number(o.maxRefine)
            ? (context.searchKey === searchKey ? context.starts : context.seeds).filter(compatible) : [];
        let warmCount = 0;
        // ----- 候選裝備 -----
        const shieldRow = (r) => r[2].includes(3) && !r[2].includes(4);
        // 多部位頭飾放在 pi 時，一起被佔掉的其他部位（equipspartlist index）
        const SLOT_PART = {};
        for (const k of Object.keys(GameEquip.PART_GAME_SLOT)) SLOT_PART[GameEquip.PART_GAME_SLOT[k]] = Number(k);
        const coveredParts = (pi, occ) => occ.map(sl => SLOT_PART[sl]).filter(qi => qi !== undefined && qi !== pi);
        function itemCandidates(pi) {
            if (lockItem[pi] || COSTUME_PARTS.includes(pi)) return [];
            const slot = GameEquip.PART_GAME_SLOT[pi];
            return rows.filter(r => {
                if (!r[2].includes(slot) || GameEquip.isCostumeItem(r) || !levelAllowed(pi, r[0])) return false;
                if (ro && pi === 0 && lockItem[1] && base[1].id && isTwoHandRow(r)) return false;
                // 多部位頭飾只放在最上面那格（頭上中下/頭上中 → 頭上；頭中下 → 頭中）
                const occ = GameEquip.occupySlots(r[2]);
                if (occ && slot !== occ[0]) return false;
                if (occ && coveredParts(pi, occ).some(qi => lockItem[qi] || (lockHole[qi] || []).some(Boolean))) return false; // 會蓋掉鎖住的部位
                if (pi === 1 && !shieldRow(r)) {
                    const dw = DUAL_WIELD[classid];
                    if (!dw || !dw.test(seriesOf(desc[r[0]]))) return false;
                }
                if (pi === 0 && !r[2].includes(4)) return false;
                // 第 1 洞鎖住：只找有洞、而且插得下那張卡的（例：副手換成武器就不能插盾牌卡）
                const lockedCard = holeLocked(pi, 0) ? base[pi].slots[0] : 0;
                if (lockedCard) {
                    const o0 = holeOptions(pi, r[0], 0);
                    if (!o0 || (version !== 'twro' && !o0.kind.startsWith('card:')) || !o0.ids.includes(lockedCard)) return false;
                }
                return canEquip(classid, desc[r[0]], version);
            }).map(r => r[0]).filter(id => !excluded.has(id));
        }
        // 每個洞能放什麼：card / enchant / costume / null
        const shieldCards = new Set((pool.cards[1] || []).filter(id => !(pool.cards[0] || []).includes(id)));
        function holeOptions(pi, itemId, h) {
            if (COSTUME_PARTS.includes(pi) && !costumeTable(itemId)) return h === 0 ? { kind: 'costume:' + pi, ids: (pool.costume[pi] || []).filter(id => !excluded.has(id)) } : null;
            const r = rowOf.get(itemId);
            // 影子沒有卡片洞，只看附魔表（例：飼養戒指第 1 洞寵物蛋、第 3 洞）
            const slotCount = SHADOW_PARTS.includes(pi) || COSTUME_PARTS.includes(pi) ? 0 : Math.min(4, (r && r[4]) || 0);
            if (h < slotCount) {
                let ids = pool.cards[pi] || [];
                if (pi === 1) ids = r && shieldRow(r) ? ids.filter(id => shieldCards.has(id)) : (pool.cards[0] || []);
                ids = ids.filter(id => !excluded.has(id) || (h === 0 && holeLocked(pi, h) && base[pi].slots[h] === id));
                return { kind: 'card:' + (pi === 1 && r && !shieldRow(r) ? 0 : pi), ids };
            }
            const entry = pool.items[itemId];
            if (!entry) return null;
            if (version === 'twro' && entry.minRefine) {
                const refine = lockItem[pi] ? base[pi].refine : refineFor(pi, desc[itemId], Number(o.maxRefine));
                if ((Number(refine) || 0) < entry.minRefine) return null;
            }
            const ench = entry.slots[h];
            if (ench && ench.length) {
                const ids = ench.filter(id => {
                    if (h === 0 && holeLocked(pi, h) && base[pi].slots[h] === id) return true;
                    if (excluded.has(id)) return false;
                    return version === 'twro' ? !!rowOf.get(id)?.[2].length : !ESSENCE_LV1.test(nameOf(id));
                });
                return { kind: 'ench:' + ids.join(','), ids };
            }
            return null;
        }

        // ----- 評估（含快取） -----
        // 鎖住的部位仍要參與每一組的套裝與詞條計算，避免以 200 組滿載起跑。
        const trial = new Trial(vm, { fullHpSp: true, equipBatch: 48, computeBatch: 96, damageProfile: makeDamageProfile(vm.skill) }); // 目前 HP/SP 一律當全滿（例：阿修羅霸凰拳看目前 SP）
        const cache = new Map(); // sig → { state, score, metrics }
        let evaluated = 0, reused = 0;
        function record(k, state, r) {
            cache.set(k, r.error ? { state, score: -Infinity, error: r.error }
                : { state, score: scoreOf(r.metrics), value: rawOf(r.metrics), ok: !mins.length || shortfall(r.metrics) === 0,
                    metrics: r.metrics, profile: r.profile });
        }
        const rawOf = (m) => (o.target === 'dps' && m.dps != null ? m.dps : m.primary.avg);
        // 條件（最低值）：沒達到的組合排在所有達到的後面；差得越少越前面（搜尋會往達標的方向走），同樣差距再比傷害
        const mins = Object.entries(o.minStats || {}).filter(([, v]) => v != null && v !== '' && Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)]);
        const shortfall = (m) => mins.reduce((t, [k, v]) => t + Math.max(0, (v - (Number(m[k]) || 0)) / Math.max(Math.abs(v), 1)), 0);
        const scoreOf = (m) => { const sf = mins.length ? shortfall(m) : 0; return sf > 0 ? rawOf(m) - sf * 1e12 : rawOf(m); };
        function bonusExtras(ranked, picked, baseline) {
            const rest = ranked.filter(x => x && x.profile && !picked.includes(x))
                .map(x => ({ x, ...marginal(x.profile, baseline?.profile) }));
            const extras = [];
            for (const key of ['reserve', 'boost', 'boost']) {
                let winner;
                for (const row of rest) {
                    if (row[key] > 0 && !extras.includes(row.x) && (!winner || row[key] > winner[key])) winner = row;
                }
                if (winner) extras.push(winner.x);
                if (extras.length >= 2) break;
            }
            return extras;
        }
        function addSlotExtras(list, top, baseline) {
            const extra = bonusExtras(list.map(x => x[2]), top.map(x => x[2]), baseline);
            for (const r of extra) top.push(list.find(x => x[2] === r));
        }
        // 同理，挑單下傷害（primary.avg）比基準高、不在 picked 裡的前 n 個（base 為 null = 不比基準）
        const avgOf = (x) => (x && x.metrics ? Number(x.metrics.primary.avg) || 0 : -Infinity);
        const avgExtras = (ranked, picked, n, base) => ranked.filter(x => x && x.metrics && !picked.includes(x) && (!base || avgOf(x) > avgOf(base)))
            .sort((a, b) => avgOf(b) - avgOf(a)).slice(0, n);
        // 主手雙手武器 → 副手清空（畫面也不會計算被佔用的副手）
        // 多部位頭飾（頭中下、頭上中下…）→ 被佔的其他頭飾部位清空（畫面上變灰、不計算）
        const twoHandFix = (s) => (s[0].id && isTwoHandRow(rowOf.get(s[0].id) || [0, '', []]) && (s[1].id || s[1].slots.some(Boolean)))
            ? Object.assign({}, s, { 1: emptyItem() }) : s;
        const normalize = (s) => {
            s = twoHandFix(s);
            for (const pi of SEARCH_PARTS) {
                const g = s[pi];
                const occ = g && g.id && GameEquip.occupySlots((rowOf.get(g.id) || [0, '', []])[2]);
                if (!occ) continue;
                for (const qi of coveredParts(pi, occ)) {
                    if (s[qi] && (s[qi].id || s[qi].slots.some(Boolean))) s = Object.assign({}, s, { [qi]: emptyItem() });
                }
            }
            return s;
        };
        async function evalStates(list, phase) {
            // 正規化及序列化各做一次，重複候選共用同一份索引字串。
            const todo = [];
            const seen = new Map();
            const keys = list.map(input => {
                const s = normalize(input), k = sigOf(s);
                if (seen.has(k)) return seen.get(k);
                seen.set(k, k);
                if (!cache.has(k)) {
                    const hit = context?.values.get(k);
                    if (hit) {
                        record(k, s, hit);
                        reused++;
                    } else todo.push([k, s]);
                }
                return k;
            });
            if (todo.length) {
                if (!trial.active) trial.begin();
                progress(phase, 0, todo.length);
                await trial.evaluate(todo.map(x => x[1]), (d, t) => progress(phase, d, t), stop, (batch, offset) => {
                    batch.forEach((r, i) => {
                        const [k, s] = todo[offset + i];
                        record(k, s, r);
                        if (context && !r.error && Number.isFinite(cache.get(k).score)) {
                            remember(context.values, k, { metrics: r.metrics, profile: r.profile }, MAX_TRIALS);
                        }
                    });
                    evaluated += batch.length;
                });
            }
            return keys.map(k => cache.get(k) || null); // 中途停止時沒算到的是 null（保持跟輸入同順序）
        }
        const withPart = (s, pi, g) => Object.assign({}, s, { [pi]: g });
        const mkItem = (pi, id) => {
            const g = { id, refine: refineFor(pi, desc[id], Number(o.maxRefine)), grade: GameEquip.itemHasGrade(vm.gameItemNames, id) ? 4 : 0,
                slots: [holeFixed(pi, id, 0) ? base[pi].slots[0] : 0, 0, 0, 0], runeOpen: 0 }; // 第 1 洞鎖住的卡跟著換上的裝備
            if (id === base[pi].id && sanitized[pi]) g.affix = sanitized[pi].slice();
            if (id !== base[pi].id) g.affix = []; // 換成別件：原本的詞條是舊裝備的，先清空（之後依詞條池補）
            return g;
        };
        // 預篩結果也會參與最終排名與跨部位交換，不能清掉使用者已鎖定的洞或詞條。
        const screeningSlots = (pi, g) => g.slots.map((_, h) => holeFixed(pi, g.id, h) ? base[pi].slots[h] : 0);
        const withHole = (s, pi, h, id) => { const g = cloneItem(s[pi]); g.slots[h] = id; return withPart(s, pi, g); };
        // 改動數（跟開始時比，裝備與每個洞各算一個）：同分時改動少的排前面，避免被「多插一張沒效果的卡」佔滿名次
        const affixChanges = (pi, a) => {
            if (!Array.isArray(a)) return 0;
            const b = baseAffix[pi] || [];
            let n = 0;
            for (let k = 0; k < Math.max(a.length, b.length); k++) {
                const x = a[k], y = b[k];
                if ((x ? x.id + x.targetId + x.value : '') !== (y ? y.id + y.targetId + y.value : '')) n++;
            }
            return n;
        };
        const changeCount = (st) => SEARCH_PARTS.reduce((n, pi) => n + affixChanges(pi, st[pi].affix) + (st[pi].id !== base[pi].id ? 1 : 0)
            + st[pi].slots.reduce((m, id, h) => m + ((id || 0) !== (base[pi].slots[h] || 0) ? 1 : 0), 0), 0);
        // 兩組之間差幾個地方（裝備、每一洞、每條詞條各算 1）；左右飾品取「直接比」與「對調比」較少的
        const lineSig = (x) => (x ? x.id + '/' + (x.targetId || '') + '/' + x.value : '');
        const partDiff = (g, h, pi, qi) => {
            let n = (g.id !== h.id ? 1 : 0) + g.slots.reduce((m, id, i) => m + ((id || 0) !== (h.slots[i] || 0) ? 1 : 0), 0);
            // 詞條 undefined = 維持頁面上原本的詞條
            const A = Array.isArray(g.affix) ? g.affix : (baseAffix[pi] || []), B = Array.isArray(h.affix) ? h.affix : (baseAffix[qi] || []);
            {
                for (let k = 0; k < Math.max(A.length, B.length); k++) if (lineSig(A[k]) !== lineSig(B[k])) n++;
            }
            return n;
        };
        const diffCount = (s, t) => {
            let n = 0;
            for (const pi of SEARCH_PARTS) if (pi !== 8 && pi !== 9) n += partDiff(s[pi], t[pi], pi, pi);
            return n + Math.min(partDiff(s[8], t[8], 8, 8) + partDiff(s[9], t[9], 9, 9), partDiff(s[8], t[9], 8, 9) + partDiff(s[9], t[8], 9, 8));
        };
        const sameScore = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-9;
        const better = (a, b) => (sameScore(a.score, b.score) ? changeCount(a.state) - changeCount(b.state) : b.score - a.score);

        // 深度模式用已試過的合法單部位變化起步。短期禁止反向移動，退火只改變探索路徑。
        async function exploreValley(best, changes, budget) {
            if (budget <= 0 || stop()) return;
            const byPart = new Map();
            for (const move of changes) {
                if (!Number.isFinite(move.r.score)) continue;
                const original = best.state[move.part];
                if ((move.item.grade || 0) === (original.grade || 0) && !partDiff(move.item, original, move.part, move.part)) continue;
                if (!byPart.has(move.part)) byPart.set(move.part, []);
                byPart.get(move.part).push(move);
            }
            if (byPart.size < 2) return;
            for (const group of byPart.values()) group.sort((a, b) => better(a.r, b.r));
            // 固定種子讓相同輸入可重現，避免重跑時最佳結果跳動。
            let seed = 314159;
            const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
            const tabu = new Map(), visited = new Set([sigOf(best.state)]);
            let current = best;
            for (let round = 0; round < 4 && !stop() && budget > 0; round++) {
                const options = [];
                for (const [part, group] of byPart) {
                    if (tabu.get(part) > round) continue;
                    const index = random() < 0.65 ? 0 : Math.floor(random() * Math.min(6, group.length));
                    const item = group[index].item;
                    const state = withPart(current.state, part, item);
                    // 不讓雙手武器或多格頭飾把其他部位擠掉。
                    if (normalize(state) !== state) continue;
                    const key = sigOf(state);
                    if (visited.has(key)) continue;
                    options.push({ part, state, key, order: random() });
                }
                if (!options.length) break;
                const batch = options.sort((a, b) => a.order - b.order).slice(0, Math.min(8, budget));
                const before = evaluated;
                const rows = await evalStates(batch.map(x => x.state), '深度搜尋－跨部位探索');
                const used = evaluated - before;
                budget -= used;
                pairStats.explored += used;
                if (stop()) return;
                const choices = batch.map((x, i) => ({ ...x, row: rows[i] }))
                    .filter(x => x.row && Number.isFinite(x.row.score))
                    .sort((a, b) => better(a.row, b.row));
                const temperature = 0.10 * Math.pow(0.55, round);
                for (const x of choices) {
                    const delta = (x.row.score - current.score) / Math.max(1, Math.abs(current.score));
                    if (delta < 0 && random() >= Math.exp(delta / temperature)) continue;
                    current = x.row;
                    visited.add(x.key);
                    tabu.set(x.part, round + 3);
                    pairStats.walkSteps++;
                    break;
                }
            }
        }

        // 各門檻分別建 Pareto 前緣，輪流取候選。估算僅決定試算順序，最終仍以原公式計分。
        async function tradeStats() {
            if (stop()) return;
            const limits = o.minStats || {}, dps = o.target === 'dps';
            let best;
            for (const row of cache.values()) {
                if (row.metrics && (!best || better(row, best) < 0) && !hasExcluded(row.state)) best = row;
            }
            if (!best) return;
            const m = best.metrics;
            const axes = [];
            const add = (key, goal, timeKey = null, sign = 1) => {
                const baseValue = sign * Number(m[key]);
                if (Number.isFinite(baseValue)) axes.push({ key, sign, timeKey, baseValue, goal: goal ?? baseValue });
            };
            if ((dps || limits.aspd) && Number.isFinite(aspdCap) && m.aspd > 0) {
                add('aspd', Number(limits.aspd) || Math.min(m.aspd, aspdCap));
            }
            if (limits.cri) add('cri', Number(limits.cri));
            if (Number.isFinite(m.skillCrit)) add('skillCrit', Math.min(100, m.skillCrit));
            if (dps && Number.isFinite(aspdCap)) {
                // 秒數已歸零或被獨延蓋住時，原始減免仍能補回另一件損失的速度。
                add('castTime', null, 'castTime', -1);
                add('delayTime', null, 'delayTime', -1);
                add('castStat', Math.min(530, m.castStat), 'castTime');
                add('vctReduction', Math.min(100, m.vctReduction), 'castTime');
                add('fixedReduction', null, 'castTime');
                add('fixedPercent', Math.min(100, m.fixedPercent), 'castTime');
                add('gcdReduction', Math.min(100, m.gcdReduction), 'delayTime');
            }
            if ((!axes.length && !o.deep && !best.profile) || !(avgOf(best) > 0)) return;

            // 同一基準下只變更一個部位，包含未進入前幾名的精修候選。
            const changes = [];
            for (const r of cache.values()) {
                if (!r.metrics || r === best) continue;
                let part = null;
                for (const pi of SEARCH_PARTS) {
                    const x = r.state[pi], y = best.state[pi];
                    if (x === y || (x.id === y.id && x.refine === y.refine && x.grade === y.grade
                        && x.slots.every((v, h) => v === y.slots[h]) && affixSig(x.affix) === affixSig(y.affix))) continue;
                    if (part !== null) { part = null; break; }
                    part = pi;
                }
                if (part !== null && !hasExcluded(r.state)) changes.push({ part, item: r.state[part], r });
            }
            function frontier(rows) {
                let high = -Infinity;
                return rows.sort((a, b) => b.delta - a.delta || b.avg - a.avg).filter(x => {
                    if (x.avg <= high) return false;
                    high = x.avg;
                    return true;
                });
            }
            const critChance = v => Math.max(0, Math.min(100, v)) / 100;
            function plansFor({ key, sign, timeKey, baseValue, goal }) {
                const losses = new Map(), gains = new Map();
                for (const { part, item, r } of changes) {
                    const delta = sign * Number(r.metrics[key]) - baseValue;
                    if (!Number.isFinite(delta) || !delta) continue;
                    let avg = avgOf(r);
                    // 用相同暴擊率比較傷害潛力，避免單換失去暴擊時先被淘汰。
                    if (key === 'skillCrit') {
                        avg += (critChance(baseValue) - critChance(r.metrics.skillCrit)) * (r.metrics.critPremium || 0);
                    }
                    if (delta < 0 && (avg <= avgOf(best) || (timeKey && r.metrics[timeKey] <= m[timeKey]))) continue;
                    const groups = delta < 0 ? losses : gains;
                    if (!groups.has(part)) groups.set(part, []);
                    groups.get(part).push({ part, item, delta, avg });
                }
                if (!losses.size || !gains.size) return [];
                const sources = Array.from(gains.values(), frontier);
                const plans = [];
                for (const group of losses.values()) for (const a of frontier(group)) {
                    for (const list of sources) {
                        if (list[0].part === a.part) continue;
                        // 找剛好補足門檻的換法與相鄰候選，容許取整與非線性效果。
                        let lo = 0, hi = list.length;
                        while (lo < hi) {
                            const mid = (lo + hi) >> 1;
                            if (baseValue + a.delta + list[mid].delta >= goal) lo = mid + 1;
                            else hi = mid;
                        }
                        for (let j = Math.max(0, lo - 2); j <= Math.min(lo, list.length - 1); j++) {
                            const b = list[j], estimate = baseValue + a.delta + b.delta;
                            const ratio = key === 'aspd' && dps
                                ? (200 - Math.min(baseValue, aspdCap)) / (200 - Math.min(estimate, aspdCap)) : 1;
                            plans.push({ a, b, meets: estimate >= goal, merit: a.avg * b.avg * ratio });
                        }
                    }
                }
                return plans.sort((a, b) => Number(b.meets) - Number(a.meets) || b.merit - a.merit);
            }
            const queues = axes.map(axis => plansFor(axis).values());
            const todo = [], seen = new Set(), budget = o.deep ? 72 : 24;
            const balance = multiplierPlans(best, changes);
            if (balance.length) queues.push(balance.values());
            let added;
            do {
                added = false;
                for (const queue of queues) {
                    for (let entry = queue.next(); !entry.done; entry = queue.next()) {
                        const { a, b } = entry.value;
                        const state = normalize({ ...best.state, [a.part]: a.item, [b.part]: b.item });
                        if (state[a.part] !== a.item || state[b.part] !== b.item) continue;
                        const key = sigOf(state);
                        if (cache.has(key) || seen.has(key)) continue;
                        seen.add(key);
                        todo.push(state);
                        added = true;
                        break;
                    }
                    if (todo.length >= budget) break;
                }
            } while (added && todo.length < budget);
            pairStats.trades = todo.length;
            if (todo.length) await evalStates(todo, '乘區與技能門檻互換');
            if (o.deep) await exploreValley(best, changes, budget - todo.length);
        }

        // 只差一兩個地方、分數又比較低的，是前面某組的小變化（換一張卡、一條詞條…），不列出來，
        // 讓結果是不同的配法。左右飾品對調不算差異
        function pickDiverse(list, n, candidates) {
            // 左右飾品互換、效果一樣的組合只留一組
            const canon = (s) => {
                const one = (g) => g.id + ':' + g.refine + ':' + g.slots.join(',') + ':' + affixSig(g.affix);
                const acc = [one(s[8]), one(s[9])].sort().join('/');
                return SEARCH_PARTS.filter(pi => pi !== 8 && pi !== 9).map(pi => one(s[pi])).join('|') + '|' + acc;
            };
            const seenCanon = new Set();
            // 同分的只留改動最少的那組（已依改動數排序，同分群組的第一個就是）
            let lastScore = null;
            const out = [];
            for (const x of list.filter(x => x.score > -Infinity && !hasExcluded(x.state)).sort(better)) {
                const k = canon(x.state);
                if (seenCanon.has(k)) continue;
                seenCanon.add(k);
                if (lastScore != null && sameScore(x.score, lastScore)) continue;
                lastScore = x.score;
                // 排名介面會合併差異很小的結果，搜尋起點則保留不同分數的鄰近配法。
                if (candidates.length < 12) candidates.push(x.state);
                if (out.some(y => diffCount(y.state, x.state) <= o.minorDiff)) continue;
                out.push(x);
                if (out.length >= n) break;
            }
            return out;
        }

        function finish() {
            const all = [...cache.values()];
            const candidates = [];
            const results = pickDiverse(all, o.results, candidates);
            if (context && results.length) {
                context.policyKey = policyKey;
                context.searchKey = searchKey;
                context.refine = Number(o.maxRefine);
                context.starts = warm.slice();
                context.seeds = candidates;
            }
            const out = { base: baseScore, results, evaluated, reused, warmCount, stopped: stop(), pairStats: typeof pairStats === 'undefined' ? null : pairStats };
            if (o.debug) out.debug = { all: [...cache.values()], sets };
            return out;
        }

        let baseScore = null;
        const sets = [];
        try {
            if (stop()) return finish();

            // ----- 1. 單件預篩：每個部位只換這一件（洞先留空） -----
            const topItems = {};
            const topItemScore = {}; // 部位 → 預篩第一名的分數
            const partCands = {};    // 部位 → 全部候選裝備 id（套裝替換用）
            const itemJobs = [];
            for (const pi of SEARCH_PARTS) {
                const ids = itemCandidates(pi);
                const cands = ro ? prioritize(ids, base[pi].id, id => poolsOf(pi,id).length, quick,
                    fallbackRank) : ids;
                partCands[pi] = new Set(cands);
                for (const id of cands) {
                    const r = rowOf.get(id);
                    const g = mkItem(pi, id);
                    let s = withPart(start, pi, g);
                    if (pi === 0 && isTwoHandRow(r)) s = withPart(s, 1, emptyItem()); // 雙手武器：副手清空
                    itemJobs.push([pi, s]);
                }
            }
            // 基準排最前面，和第一批候選共用往返。中斷時可從快取取得已完成的基準。
            const itemRes = await evalStates([base, ...itemJobs.map(x => x[1])], '單件預篩');
            baseScore = itemRes.shift();
            if (stop()) return finish();
            itemJobs.forEach(([pi], i) => { if (itemRes[i]) (topItems[pi] = topItems[pi] || []).push(itemRes[i]); });
            for (const pi of Object.keys(topItems)) {
                const ranked = topItems[pi].filter(x => x.score > -Infinity).sort((a, b) => b.score - a.score);
                topItemScore[pi] = ranked.length ? ranked[0].score : -Infinity;
                // 有詞條池的裝備預篩時還沒有詞條，分數偏低；每個部位額外保留前 2 件有詞條池的
                const top = ranked.slice(0, o.topItems);
                for (const x of ranked.filter(x => poolsOf(pi, x.state[pi].id).length).slice(0, 2)) if (!top.includes(x)) top.push(x);
                for (const x of bonusExtras(ranked, top, baseScore)) top.push(x); // 依乘區及技能需求額外保留至多 2 件
                // 有條件時：名單可能被「只加 FLEE/HP 的裝備」佔滿，另外保留傷害最高的 2 件
                if (mins.length) for (const x of ranked.filter(x => !top.includes(x)).sort((a, b) => b.value - a.value).slice(0, 2)) top.push(x);
                // DPS：單下傷害最高的另外保留 2 件。攻速剛好卡在門檻時，增傷但掉攻速的裝備（例：敏捷戰靴→智慧戰靴）
                // 單換 DPS 會變差，要配上補攻速的換法才會贏，預篩不能先把它刷掉
                if (o.target === 'dps') for (const x of avgExtras(ranked, top, 2, null)) top.push(x); // 預篩時洞是空的，不跟基準比
                topItems[pi] = top.map(x => x.state[pi]);
            }
            if (stop()) return finish();

            // ----- 2. 洞的預篩：卡片／附魔／服飾石各自排名（同一種洞只排一次） -----
            const topSlot = {}; // kind → [id]
            const slotJobs = [];
            const hosts = {}; // kind → 用哪個部位/裝備試
            for (const pi of SEARCH_PARTS) {
                const items = [start[pi], ...(topItems[pi] || [])];
                for (const g of items) {
                    for (let h = 0; h < 4; h++) {
                        if (holeFixed(pi, g.id, h)) continue;
                        const opt2 = holeOptions(pi, g.id, h);
                        if (!opt2 || hosts[opt2.kind]) continue;
                        hosts[opt2.kind] = { pi, g, h, ids: opt2.ids };
                    }
                }
            }
            const hostState = {}; // kind → 這種洞空著的狀態（比對「插了等於沒插」用）
            for (const [kind, hst] of Object.entries(hosts)) {
                const host = withPart(start, hst.pi, Object.assign(cloneItem(hst.g), { slots: screeningSlots(hst.pi, hst.g) }));
                hostState[kind] = host;
                for (const id of hst.ids) slotJobs.push([kind, withHole(host, hst.pi, hst.h, id), id]);
            }
            const hostKinds = Object.keys(hostState);
            // 空洞基準與卡片互不相依，合批省掉尾端的小請求。
            const slotRes = await evalStates(slotJobs.map(x => x[1]).concat(hostKinds.map(k => hostState[k])), '卡片／附魔預篩');
            const hostRes = slotRes.slice(slotJobs.length);
            // 效果指紋：分數、單下傷害、攻速、詠唱、延遲（有條件時再加條件數值）。跟空洞一樣 = 這個卡/附魔對目前配裝沒有作用
            // （例：已有二刀連擊石 Lv3 時，黑蛇卡的二刀連擊 Lv1 不會生效），不列入候選，免得結果出現沒意義的換卡
            const effSig = (r) => (r && r.metrics ? [r.score, r.metrics.primary.avg, r.metrics.aspd, r.metrics.castTime, r.metrics.delayTime, ...mins.map(([k]) => r.metrics[k])].join('|') : '');
            const hostSig = {}, hostRows = {};
            hostKinds.forEach((k, i) => { hostRows[k] = hostRes[i]; hostSig[k] = effSig(hostRes[i]); });
            slotJobs.forEach(([kind, , id], i) => {
                const r = slotRes[i];
                if (r && hostSig[kind] && effSig(r) === hostSig[kind] && !hasNewPotential(r.profile, hostRows[kind].profile)) return;
                (topSlot[kind] = topSlot[kind] || []).push([id, r ? r.score : -Infinity, r]);
            });
            for (const k of Object.keys(topSlot)) {
                const list = topSlot[k].sort((a, b) => b[1] - a[1]);
                const top = list.slice(0, o.topSlots);
                addSlotExtras(list, top, hostRows[k]);
                if (o.target === 'dps') { // 同上：單下傷害最高的另外保留 2 個
                    const ex = avgExtras(list.map(x => x[2]).filter(Boolean), top.map(x => x[2]), 2, null);
                    for (const r of ex) top.push(list.find(x => x[2] === r));
                }
                topSlot[k] = top.map(x => x[0]);
            }
            if (stop()) return finish();

            // ----- 2b. 詞條預篩：每個池的每一條，各個詞條（取最大值）單獨試算排名 -----
            const topAff = {}, topAffScore = {}; // 'aff:池:第幾條' → [候選 index]、第一名分數
            {
                const jobs = [];
                const done = new Set();
                for (const pi of SEARCH_PARTS) {
                    for (const g of [start[pi], ...(topItems[pi] || [])]) {
                        for (const pn of poolsOf(pi, g.id)) {
                            if (done.has(pi + '|' + pn)) continue;
                            done.add(pi + '|' + pn);
                            optPools[pn].forEach((line, L) => {
                                if (affixLocked(pi, g.id, L)) return;
                                line.forEach((op, idx) => {
                                    const aff = baseAffix[pi].map((v, k) => affixLocked(pi, g.id, k) ? v : null);
                                    aff[L] = optEntry(op);
                                    jobs.push(['aff:' + pn + ':' + L, idx, withPart(start, pi, Object.assign(cloneItem(g), { slots: screeningSlots(pi, g), affix: aff, affixPool: pn }))]);
                                });
                            });
                        }
                    }
                }
                const res = await evalStates(jobs.map(x => x[2]), '詞條預篩');
                const acc = {};
                jobs.forEach(([kind, idx], i) => { (acc[kind] = acc[kind] || []).push([idx, res[i] ? res[i].score : -Infinity, res[i]]); });
                for (const [kind, list] of Object.entries(acc)) {
                    list.sort((a, b) => b[1] - a[1]);
                    const top = list.slice(0, o.topSlots);
                    addSlotExtras(list, top, baseScore);
                    topAff[kind] = top.map(x => x[0]);
                    topAffScore[kind] = list.length ? list[0][1] : -Infinity;
                }
            }
            if (stop()) return finish();
            // 依詞條池補詞條：每一條取預篩第一名；有多個池時選各條第一名分數加總最高的（或指定 forcePool）。
            // 沒有詞條池：原本那件維持頁面上的詞條，換成別件就清空
            const fillAffix = (pi, g, forcePool) => {
                const pools = poolsOf(pi, g.id);
                if (!pools.length) return g;
                const pick = forcePool || pools.slice().sort((a, b) => {
                    const sc = (pn) => optPools[pn].reduce((t, line, L) => t + (topAffScore['aff:' + pn + ':' + L] || 0), 0);
                    return sc(b) - sc(a);
                })[0];
                const out = cloneItem(g);
                const n = Math.max(optPools[pick].length, (baseAffix[pi] || []).length);
                out.affix = [];
                for (let L = 0; L < Math.min(5, n); L++) {
                    if (affixLocked(pi, g.id, L)) { out.affix[L] = baseAffix[pi][L] || null; continue; }
                    const line = optPools[pick][L];
                    const best = line && (topAff['aff:' + pick + ':' + L] || [])[0];
                    out.affix[L] = line && best != null ? optEntry(line[best]) : null;
                }
                out.affixPool = pick;
                return out;
            };
            // 用各洞預篩第一名補滿。原本那件裝備：鎖住的洞、以及沒有候選的洞（使用者自己放的）保留；換成別件時全部重填
            const fillHoles = (pi, g) => {
                const out = cloneItem(g);
                const original = g.id === base[pi].id;
                for (let h = 0; h < 4; h++) {
                    if (holeFixed(pi, g.id, h)) { out.slots[h] = base[pi].slots[h]; continue; }
                    const opt2 = holeOptions(pi, g.id, h);
                    if (opt2) out.slots[h] = (topSlot[opt2.kind] && topSlot[opt2.kind][0]) || 0;
                    else if (!original) out.slots[h] = 0;
                }
                return fillAffix(pi, out);
            };

            // ----- 套裝：跟候選裝備有關的套裝，整套一次換上（單換一件看不出套裝效果） -----
            {
                const ids = new Set();
                for (const pi of SEARCH_PARTS) {
                    const hosts = new Set(partCands[pi]);
                    const original = levelAllowed(pi, base[pi].id) ? base[pi] : start[pi];
                    hosts.add(original.id);
                    for (const id of original.slots) if (id) ids.add(id);
                    for (const id of hosts) {
                        if (id) ids.add(id);
                        // 正式服附魔表很大，僅查此輪實際可用的卡片與附魔。
                        if (version !== 'twro') continue;
                        for (let h = 0; h < 4; h++) {
                            if (holeFixed(pi, id, h)) continue;
                            for (const stone of holeOptions(pi, id, h)?.ids || []) ids.add(stone);
                        }
                    }
                }
                // 只由卡片／服飾石／附魔組成的套裝（例：近戰石 頭上+頭中+頭下）也要查得到
                if (version !== 'twro') {
                    for (const list of Object.values(pool.cards || {})) for (const id of list) ids.add(id);
                    for (const list of Object.values(pool.costume || {})) for (const id of list) ids.add(id);
                    for (const e of Object.values(pool.items || {})) for (const list of Object.values(e.slots || {})) for (const id of list) ids.add(id);
                }
                const list = [...ids], seen = new Set();
                for (let i = 0; i < list.length; i += 300) {
                    const idsChunk = list.slice(i, i + 300), key = idsChunk.join(',');
                    let group = setCache.get(key);
                    if (!group) {
                        const res = await postJSON(vm.apiBaseUrl + '/equip-sets', { version, ids: idsChunk }, stop);
                        group = res.sets || [];
                        remember(setCache, key, group, MAX_SET_BATCHES);
                    }
                    for (const st of group) if (!seen.has(st.id) && new Set(st.items).size >= 2 && (version !== 'twro' || st.items.every(id => ids.has(id)))) { seen.add(st.id); sets.push(st); }
                }
            }
            const isCardId = (id) => { const r = rowOf.get(id); return !!(r && r[2].includes(-1)); };
            // 把一個套裝放進狀態：身上已有的不動；裝備放進可裝的未鎖部位；卡片／附魔／服飾石放進能插的洞。放不下就回傳 null
            const applySet = (s0, set) => {
                const st = Object.assign({}, s0);
                const used = new Set();
                let changed = false;
                const items = set.items.slice().sort((a, b) => (isCardId(a) ? 1 : 0) - (isCardId(b) ? 1 : 0)); // 先放裝備，卡片才有洞可插
                for (const id of items) {
                    if (excluded.has(id)) return null;
                    const have = SEARCH_PARTS.find(pi => !used.has('p' + pi) && st[pi].id === id);
                    if (have !== undefined) { used.add('p' + have); continue; }
                    if (!isCardId(id)) {
                        const pi = SEARCH_PARTS.find(p => !used.has('p' + p) && !lockItem[p] && partCands[p] && partCands[p].has(id));
                        if (pi === undefined) return null;
                        st[pi] = fillHoles(pi, mkItem(pi, id));
                        if (pi === 0 && isTwoHandRow(rowOf.get(id))) st[1] = emptyItem();
                        used.add('p' + pi); changed = true;
                        continue;
                    }
                    let placed = false;
                    for (const p of SEARCH_PARTS) {
                        for (let h = 0; h < 4 && !placed; h++) if (!used.has('h' + p + ':' + h) && st[p].slots[h] === id) { used.add('h' + p + ':' + h); placed = true; }
                        if (placed) break;
                    }
                    for (const p of SEARCH_PARTS) {
                        if (placed) break;
                        for (let h = 0; h < 4; h++) {
                            if (used.has('h' + p + ':' + h) || holeFixed(p, st[p].id, h)) continue;
                            const opt2 = holeOptions(p, st[p].id, h);
                            if (!opt2 || !opt2.ids.includes(id)) continue; // 卡片洞、附魔洞、服飾石都可以
                            const g = cloneItem(st[p]); g.slots[h] = id; st[p] = g;
                            used.add('h' + p + ':' + h); placed = true; changed = true;
                            break;
                        }
                    }
                    if (!placed) return null;
                }
                return changed ? st : null;
            };

            // ----- 3. Beam search -----
            // 起點：目前裝備＋洞補滿；以及「每個部位單換就比較好的，全部換上」（從空裝開始時少走很多輪）
            const seed = Object.assign({}, start);
            for (const pi of SEARCH_PARTS) seed[pi] = fillHoles(pi, start[pi]);
            const greedy = Object.assign({}, seed);
            for (const pi of SEARCH_PARTS) {
                const best = (topItems[pi] || [])[0];
                if (!best || !(topItemScore[pi] > baseScore.score)) continue;
                greedy[pi] = fillHoles(pi, best);
                if (pi === 0 && isTwoHandRow(rowOf.get(best.id))) greedy[1] = emptyItem();
            }
            const starts = [start, seed, greedy];
            const startKeys = new Set(starts.map(s => sigOf(normalize(s))));
            for (const s of warm) {
                const key = sigOf(normalize(s));
                if (startKeys.has(key)) continue;
                startKeys.add(key);
                starts.push(s);
                if (++warmCount === 3) break;
            }
            let beam = [...new Set(await evalStates(starts, '組合搜尋'))].filter(Boolean).sort(better).slice(0, Math.max(3, o.beam));
            // 統計：多件組合試了幾組、幾輪的第一名來自多件組合；整套替換同理
            var pairStats = { tried: 0, wins: 0, sets: 0, setWins: 0, setCount: sets.length,
                narrowed: 0, pruned: 0, trades: 0, explored: 0, walkSteps: 0 };
            // 一般模式保留接近第一名的起點。深度模式、條件未達或分數相近時維持原寬度。
            function adaptiveBeam(nodes) {
                if (o.deep || nodes.length < 2 || !nodes[0].ok || !(nodes[0].score > 0)) return nodes;
                const best = nodes[0].score;
                const floor = nodes[1].score < best * 0.70 && !mins.length ? 1 : 2;
                const keep = nodes.filter((r, i) => i < floor || r.score >= best * 0.95);
                pairStats.narrowed += nodes.length - keep.length;
                return keep;
            }
            // 一步：從 nodes 展開（換裝備／洞／詞條、整套替換、多件組合），留下前 width 組
            const step = async (nodes, label, width) => {
                const beam = adaptiveBeam(nodes);
                const next = [];      // 狀態
                const origin = [];    // 對應的 [來源節點 index, 改的部位]
                beam.forEach((node, ni) => {
                    const s = node.state;
                    for (const pi of SEARCH_PARTS) {
                        if (pi === 1 && s[0].id && isTwoHandRow(rowOf.get(s[0].id) || [0, '', []])) continue;
                        // 換裝備（洞用預篩第一名補滿）；另外試「原本洞裡的卡片／附魔插得下就沿用」的版本
                        // （預篩第一名常是攻速卡，換成增傷裝備時沿用原本的增傷卡才看得出增傷，例：敏捷戰靴→智慧戰靴）
                        for (const g of topItems[pi] || []) {
                            if (g.id === s[pi].id) continue;
                            const filled = fillHoles(pi, g);
                            const kept = cloneItem(filled);
                            for (let h = 0; h < 4; h++) {
                                const cur = s[pi].slots[h];
                                if (!cur || holeFixed(pi, g.id, h)) continue;
                                const opt2 = holeOptions(pi, g.id, h);
                                if (opt2 && opt2.ids.includes(cur)) kept.slots[h] = cur;
                            }
                            const variants = ni >= 2 || kept.slots.join(',') === filled.slots.join(',') ? [filled] : [filled, kept]; // 只從前 2 組出發（跟整套替換一樣，省時間）
                            for (const v of variants) {
                                let n = withPart(s, pi, v);
                                if (pi === 0 && isTwoHandRow(rowOf.get(g.id))) n = withPart(n, 1, emptyItem());
                                next.push(n); origin.push([ni, pi]);
                            }
                        }
                        // 換洞
                        for (let h = 0; h < 4; h++) {
                            if (holeFixed(pi, s[pi].id, h)) continue;
                            const opt2 = holeOptions(pi, s[pi].id, h);
                            if (!opt2) continue;
                            for (const id of topSlot[opt2.kind] || []) if (id !== s[pi].slots[h]) { next.push(withHole(s, pi, h, id)); origin.push([ni, pi]); }
                        }
                        // 換詞條：同一個池換某一條；或換成另一個池（各條用預篩第一名）
                        const pools = poolsOf(pi, s[pi].id);
                        if (pools.length) {
                            const cur = s[pi].affixPool && pools.includes(s[pi].affixPool) ? s[pi].affixPool : null;
                            for (const pn of pools) {
                                if (pn !== cur) { next.push(withPart(s, pi, fillAffix(pi, s[pi], pn))); origin.push([ni, pi]); continue; }
                                optPools[pn].forEach((line, L) => {
                                    if (affixLocked(pi, s[pi].id, L)) return;
                                    for (const idx of topAff['aff:' + pn + ':' + L] || []) {
                                        const e = optEntry(line[idx]);
                                        const curE = s[pi].affix && s[pi].affix[L];
                                        if (curE && curE.id === e.id && curE.targetId === e.targetId && curE.value === e.value) continue;
                                        const g2 = cloneItem(s[pi]); g2.affix = (g2.affix || []).slice(); g2.affix[L] = e;
                                        next.push(withPart(s, pi, g2)); origin.push([ni, pi]);
                                    }
                                });
                            }
                        }
                    }
                    // 整套替換：只從前 2 組出發（套裝數量多，全部節點都試太慢）
                    if (ni < 2) for (const set of sets) { const st = applySet(s, set); if (st) { next.push(st); origin.push([ni, -1]); } }
                });
                const evald = await evalStates(next, label);
                // 多件一起換：攻速／詠唱已經到頂時，「A 換增傷、B 換攻速」要一起換才會變好，單換一件都看不出來。
                // 從前 4 組出發，取單換後「單下傷害提高最多」與「攻速、詠唱、延遲改善最多」的換法各 8 個：
                //   DPS：兩邊不同部位兩兩組合；深度搜尋另外從這些換法任選 3 個不同部位組合（兩種目標都會做）
                const pairs = [];
                const partSig = (g) => (g ? g.id + ':' + g.refine + ':' + g.slots.join(',') + ':' + affixSig(g.affix) : '');
                const combine = (node, ks) => {
                    let st = Object.assign({}, node.state);
                    for (const k of ks) for (const pi of k.parts) st[pi] = k.r.state[pi]; // 主手換雙手武器時，副手由 normalize 清空
                    return st;
                };
                const disjoint = (ks) => { const seen = new Set(); for (const k of ks) for (const pi of k.parts) { if (seen.has(pi)) return false; seen.add(pi); } return true; };
                for (let ni = 0; ni < Math.min(4, beam.length); ni++) {
                    const node = beam[ni], nm = node.metrics;
                    if (!nm) continue;
                    // 換法 = 改了哪些部位（單換 1 個；整套替換可能好幾個，例：廢柴與沙漠之都卡片＋廢柴魔物蛋）
                    const kids = evald.map((r, i) => ({ r, from: origin[i][0] })).filter(k => k.r && k.from === ni && k.r.metrics)
                        .map(k => Object.assign(k, { parts: SEARCH_PARTS.filter(pi => partSig(k.r.state[pi]) !== partSig(node.state[pi])) }))
                        .filter(k => k.parts.length);
                    const dmg = kids.filter(k => k.r.metrics.primary.avg > nm.primary.avg)
                        .sort((a, b) => b.r.metrics.primary.avg - a.r.metrics.primary.avg).slice(0, 8);
                    // 速度改善（秒）：攻速間隔（ASPD 用封頂值）＋詠唱＋延遲各自縮短多少的加總。
                    // 不去猜「哪一邊卡住循環」：每個技能的 DPS 算法不同（例：魔力拳跟著普攻走，延遲 0.3 秒時 ASPD 還是有影響），
                    // 猜錯會整個漏掉。攻速已經到頂時多出來的 ASPD 是「餘裕」：配一件掉攻速但增傷的才看得出來，正是多件組合要找的
                    const cycleOf = (m) => ({ a: (200 - Math.min(Number(m.aspd) || 0, aspdCap)) / 50, s: (m.castTime || 0) + (m.delayTime || 0) });
                    const nc = cycleOf(nm);
                    const speedGain = (m) => { const c = cycleOf(m); return (nc.a - c.a) + (nc.s - c.s); };
                    // 速度候選兩種各取 5（去重）：縮短最多的，和換上後 DPS 最高（掉傷害最少）的。
                    // 只取縮短最多的會被「詠唱縮很多但傷害掉更多」的裝備佔滿，漏掉小幅提速的
                    // （例：WL 換無名將軍戰盔丟掉變詠 -10%，要配變詠石(頭中) -3% 一起換）
                    let spd = [];
                    if (o.target === 'dps') {
                        const fast = kids.filter(k => speedGain(k.r.metrics) > 0);
                        const byGain = fast.slice().sort((a, b) => speedGain(b.r.metrics) - speedGain(a.r.metrics)).slice(0, 5);
                        const byDps = fast.slice().sort((a, b) => (b.r.metrics.dps || 0) - (a.r.metrics.dps || 0)).slice(0, 5);
                        spd = [...new Set([...byGain, ...byDps])];
                    }
                    if (o.target === 'dps') for (const d of dmg) for (const sp of spd) if (disjoint([d, sp])) pairs.push(combine(node, [d, sp]));
                    if (o.deep) {
                        const L = [...new Set([...dmg, ...spd])];
                        if (o.target !== 'dps') for (let a = 0; a < L.length; a++) for (let b = a + 1; b < L.length; b++) if (disjoint([L[a], L[b]])) pairs.push(combine(node, [L[a], L[b]]));
                        // 分支限界只用於可行性。每個後續換法至少要有一個未佔用的部位，
                        // 相容換法數量不足時整支略過，不以單件傷害推測套裝的上限。
                        const extend = (picked, available) => {
                            const need = 3 - picked.length;
                            if (available.length < need) { pairStats.pruned++; return; }
                            for (let i = 0; i <= available.length - need; i++) {
                                const move = available[i], path = [...picked, move];
                                if (need === 1) { pairs.push(combine(node, path)); continue; }
                                const rest = available.slice(i + 1).filter(x => disjoint([move, x]));
                                extend(path, rest);
                            }
                        };
                        extend([], L);
                    }
                }
                const pairRes = pairs.length ? await evalStates(pairs, label + '－多件組合') : [];
                const merged = [...new Set([...beam, ...evald.filter(Boolean), ...pairRes.filter(Boolean)])].sort(better);
                pairStats.tried += pairs.length;
                if (merged[0] && pairRes.includes(merged[0])) pairStats.wins++;
                const setKids = evald.filter((r, i) => r && origin[i][1] === -1);
                pairStats.sets += setKids.length;
                if (merged[0] && setKids.includes(merged[0])) pairStats.setWins++;
                // evalStates 對同簽章只建立一個快取物件，引用去重即可。
                const uniq = merged.slice(0, width);
                return { beam: uniq, improved: uniq[0].score > beam[0].score };
            };
            for (let round = 0; round < o.rounds && !stop(); round++) {
                const r = await step(beam, `組合搜尋（第 ${round + 1} 輪）`, o.beam);
                beam = r.beam;
                pairStats.rounds = round + 1;
                pairStats.hitCap = r.improved && round + 1 >= o.rounds;
                if (!r.improved) break;
            }
            // 收尾：輪數用完時還在進步，最後找到的那組從沒被試過整套替換／多件組合（例：暴擊裝備加齊後，
            // 「山岳之都卡＋太子蛋」套裝才比單件好）。只展開前 2 組，一直做到沒有進步為止
            if (pairStats.hitCap) {
                for (let k = 0; k < o.polish && !stop(); k++) {
                    const r = await step(beam.slice(0, 2), `收尾（第 ${k + 1} 次）`, 2);
                    pairStats.polish = k + 1;
                    if (r.improved) pairStats.polishWins = (pairStats.polishWins || 0) + 1;
                    beam = r.beam;
                    if (!r.improved) break;
                }
            }
            // 精修：預篩是在「開始時的配裝」下排名的，但很多東西的價值要看最後的配裝（攻速剛好卡門檻、
            // 二刀連擊已經有更高等級、暴擊堆上去後暴傷才有用…）。對目前第一名，每個部位的全部候選裝備、
            // 每個洞的全部卡片／附魔各單換一次；有進步就換上、再做一次多件組合，直到沒有進步
            for (let k = 0; k < o.refine && !stop() && beam[0]; k++) {
                const s = beam[0].state;
                const next = [];
                for (const pi of SEARCH_PARTS) {
                    const twoHandOff = pi === 1 && s[0].id && isTwoHandRow(rowOf.get(s[0].id) || [0, '', []]);
                    if (twoHandOff) continue;
                    for (const id of partCands[pi] || []) {
                        if (id === s[pi].id) continue;
                        const filled = fillHoles(pi, mkItem(pi, id));
                        const kept = cloneItem(filled);
                        for (let h = 0; h < 4; h++) {
                            const cur = s[pi].slots[h];
                            if (!cur || holeFixed(pi, id, h)) continue;
                            const opt2 = holeOptions(pi, id, h);
                            if (opt2 && opt2.ids.includes(cur)) kept.slots[h] = cur;
                        }
                        for (const v of (kept.slots.join(',') === filled.slots.join(',') ? [filled] : [filled, kept])) {
                            let n = withPart(s, pi, v);
                            if (pi === 0 && isTwoHandRow(rowOf.get(id))) n = withPart(n, 1, emptyItem());
                            next.push(n);
                        }
                    }
                    for (let h = 0; h < 4; h++) {
                        if (holeFixed(pi, s[pi].id, h)) continue;
                        const opt2 = holeOptions(pi, s[pi].id, h);
                        if (!opt2) continue;
                        for (const id of opt2.ids) if (id !== s[pi].slots[h]) next.push(withHole(s, pi, h, id));
                    }
                }
                const res = (await evalStates(next, `精修（第 ${k + 1} 次）`)).filter(Boolean);
                const best = res.sort(better)[0];
                pairStats.refine = k + 1;
                if (!best || !(best.score > beam[0].score) || sameScore(best.score, beam[0].score)) break;
                pairStats.refineWins = (pairStats.refineWins || 0) + 1;
                // 換上後再從新的第一名做一次多件組合／整套替換（單換到頂後，常常還差一組成對替換）
                const r = await step([best, ...beam.filter(x => x !== best)].slice(0, 2), `精修（第 ${k + 1} 次）－組合`, 2);
                beam = r.beam;
            }
            await tradeStats();
            return finish();

        } catch (err) {
            if (!(err instanceof TrialRequestError) || (!evaluated && !reused && !stop())) throw err;
            if (!baseScore) baseScore = cache.get(sigOf(normalize(base))) || null;
            const partial = finish();
            partial.stopped = true;
            if (!stop()) partial.warning = err.message + '。搜尋中斷，僅列出已完成試算的結果。';
            return partial;
        } finally {
            await trial.end();
        }
    }

    // 把搜尋結果的一組套到頁面：裝備（不帶 affix）＋有決定詞條的部位寫入詞條欄，再正常計算
    function applyState(vm, state) {
        for (const pi of SEARCH_PARTS) {
            const g = state[pi];
            if (!g || !vm.equipspartlist[pi]) continue;
            if (COSTUME_PARTS.includes(pi)) {
                const part = vm.equipspartlist[pi];
                const current = part.gameItem || emptyItem();
                if (vm.gameEquipVersion === 'twro' && current.id === g.id) {
                    part.gameItem = Object.assign({}, current, { slots: g.slots.slice() });
                } else if ((current.slots || [])[0] !== g.slots[0]) {
                    const slots = (current.slots || [0, 0, 0, 0]).slice();
                    slots[0] = g.slots[0];
                    part.gameItem = Object.assign({}, current, { slots });
                }
                continue;
            }
            vm.equipspartlist[pi].gameItem = itemOnly(g);
            if (Array.isArray(g.affix)) writeAffix(vm, pi, g.affix);
        }
        vm.onOption();
    }

    // ================= 對話框 =================

    Vue.component('auto-equip-dialog', {
        props: { visible: Boolean, app: { type: Object, required: true } },
        data: () => ({
            target: 'damage', deep: false, quickAffix: false, skipRare: true, rareLimit: 30, lockItem: fixedCostumes(), lockHole: {}, lockAffix: {}, exclude: [], running: false, stopFlag: false,
            showCount: 10, maxRefine: 12, // 顯示組數；換上的裝備精煉值（影子、可精煉飾品最多 +10）
            exVisible: false, exQuery: '', // 排除清單視窗
            setVisible: false, // 目標設定視窗（目標、深度搜尋、條件）
            // 條件（最低值）：on 開關 + 數值
            cond: { hp: { on: false, v: null }, flee: { on: false, v: null }, aspd: { on: false, v: null }, hit: { on: false, v: null }, cri: { on: false, v: null } },
            COND_KEYS: [['hp', 'HP'], ['flee', 'FLEE'], ['aspd', 'ASPD'], ['hit', 'HIT'], ['cri', 'CRI']],
            phase: '', done: 0, total: 0, out: null, error: '', startedAt: 0, elapsed: 0,
        }),
        computed: {
            parts() {
                const a = this.app;
                return SEARCH_PARTS.filter(pi => a.equipspartlist[pi]).map(pi => {
                    const p = a.equipspartlist[pi];
                    const g = p.gameItem || emptyItem();
                    const ai = affixIndexOf(a, pi);
                    const affix = ai > -1 && a.equipspartlist[ai] ? readAffix(a, pi) : null;
                    return { pi, label: a.t(p.id, p.label), item: g, costume: COSTUME_PARTS.includes(pi), shadow: SHADOW_PARTS.includes(pi), affix };
                });
            },
            keyLocked() { return KEY_PARTS.filter(pi => this.lockItem[pi]).length; },
            supported() { return SUPPORTED_DAMAGE_TYPES.includes(Number(this.app.skill.DamageTypeIdx)); },
            canStart() { return !this.running && this.supported && this.keyLocked >= 1 && !!this.app.status.classid; },
            pct() { return this.total ? Math.round(this.done / this.total * 100) : 0; },
            excludeKey() { return 'AutoEquip_Exclude_' + this.app.gameEquipVersion; },
            // 頁面「現在」的數字（套用某一組之後會跟著變）；搜尋中頁面狀態會被試算改動，先顯示開始時的數字
            current() {
                if (!this.out) return null;
                const tgt = this.out.target;
                if (this.running) return this.out.base ? this.metricRow(this.out.base.metrics, tgt) : null;
                const a = this.app;
                const m = a.currentDamageMetrics();
                return this.metricRow({ primary: m.primary, dps: m.dps, aspd: a.attritube.ASPD,
                    castTime: a.computeattribute.CastTime, delayTime: a.computeattribute.DelayTime, ...this.pageStats() }, tgt);
            },
            pageLoading() { return !!this.app.anyDamageApiLoading || !!this.app.gameEquipLoading; },
        },
        watch: {
            // 排除清單依版本存在這台瀏覽器（只是個人偏好，讀寫失敗就當沒有）
            excludeKey: { immediate: true, handler(k) {
                try { const v = JSON.parse(localStorage.getItem(k) || '[]'); this.exclude = Array.isArray(v) ? v.map(Number).filter(x => x > 0) : []; } catch (e) { this.exclude = []; }
            } },
        },
        methods: {
            t(k, d) { return this.app.t(k, d); },
            name(id) { return id ? this.app.gameItemName(id) : this.t('ui.autoequip.empty', '空'); },
            isLockedHole(pi, h) { return !!(this.lockHole[pi] && this.lockHole[pi][h]); },
            toggleItem(pi) {
                if (COSTUME_PARTS.includes(pi)) return;
                const on = !this.lockItem[pi];
                this.$set(this.lockItem, pi, on);
                // 裝備解鎖 → 第 2～4 洞、詞條的鎖一起解開（換了裝備，那些洞、詞條池不一定一樣）
                if (!on && this.lockHole[pi]) this.$set(this.lockHole, pi, [this.lockHole[pi][0], false, false, false]);
                if (!on && this.lockAffix[pi]) this.$set(this.lockAffix, pi, [false, false, false, false, false]);
            },
            isLockedAffix(pi, k) { return !!(this.lockAffix[pi] && this.lockAffix[pi][k]); },
            toggleAffix(pi, k) {
                if (COSTUME_PARTS.includes(pi) || !this.lockItem[pi]) return;
                const a = (this.lockAffix[pi] || [false, false, false, false, false]).slice();
                a[k] = !a[k];
                this.$set(this.lockAffix, pi, a);
            },
            // 一筆效果（{EffectType, EffectNumber, targetId} 或 {id, targetId, value}）→「對大體型 % 20」這種文字
            effectText(e) {
                if (!e) return '';
                const a = this.app;
                const et = e.EffectType || a.effecttypelist.find(x => x.id === e.id) || { id: e.id, label: e.id };
                const v = e.EffectType ? e.EffectNumber : e.value;
                const def = a.effecttypelist.find(x => x.id === et.id) || {};
                return a.formatEffectLabelForEffect({ EffectType: et, targetId: e.targetId || null }) + ' ' + (def.opersymbol || '').replace('\\', '') + v + (def.suffixsymbol || '').replace('\\', '');
            },
            itemLockTitle(p) {
                if (p.costume && this.app.gameEquipVersion === 'twro') return '服飾與詞條固定，附魔依正式服洞位資料搜尋，可分洞鎖定';
                if (p.costume) return this.t('ui.autoequip.fixedcostume', '服飾本體與詞條固定，附魔石可在第 1 洞單獨鎖定');
                if (!p.item.id) return this.t('ui.autoequip.lockempty', '鎖住空的 = 這個部位保持空的，不搜裝備');
                return this.t('ui.autoequip.lockitem', '鎖住這件裝備不替換');
            },
            // 多洞服飾使用正式服資料，Zero 只開放第一洞。
            holeLockable(p, h) {
                if (p.costume) return h === 0 || (this.app.gameEquipVersion === 'twro' && !!p.item.id);
                return h === 0 || !!this.lockItem[p.pi];
            },
            holeLockTitle(p, h) {
                if (!this.holeLockable(p, h)) return this.t('ui.autoequip.lockholeneeditem', '要先鎖住裝備，才能鎖第 2～4 洞');
                if (h === 0 && !p.costume && !this.lockItem[p.pi] && this.app.gameEquipVersion === 'twro') return '換裝時只搜尋能保留第 1 洞卡片或附魔的裝備';
                if (h === 0 && !p.costume && !this.lockItem[p.pi]) return this.t('ui.autoequip.lockhole1', '鎖住第 1 洞：換裝備時只找有洞、插得下這張卡的裝備，卡片保留');
                return this.t('ui.autoequip.lockhole', '鎖住這一洞不替換');
            },
            toggleHole(pi, h) {
                const a = (this.lockHole[pi] || [false, false, false, false]).slice();
                a[h] = !a[h];
                this.$set(this.lockHole, pi, a);
            },
            isExcluded(id) { return !!id && this.exclude.includes(id); },
            hasContent(p) { return !!(p.item.id || p.item.slots.some(Boolean) || (p.affix && p.affix.length)); },
            // 清空頁面上這個部位：裝備＋4 個洞＋詞條欄（之後要保持空的就再鎖住）
            clearPart(p) {
                if (p.costume) return;
                const a = this.app;
                a.equipspartlist[p.pi].gameItem = emptyItem();
                writeAffix(a, p.pi, []);
                a.onOption();
            },
            // 道具說明視窗（跟裝備欄的「裝備說明」同一個，可拖曳、可開多個；再點一次關閉）
            // 視窗開在點的那一列下方，不蓋住同一列的其他格
            showDesc(id, ev) {
                if (!id) return;
                const r = ev && ev.target && ev.target.getBoundingClientRect ? ev.target.getBoundingClientRect() : null;
                this.app.toggleGameDesc({ key: 'item:' + id, id, x: r ? r.left - 16 : 200, y: r ? r.bottom + 28 : 120 });
            },
            saveExclude() { try { localStorage.setItem(this.excludeKey, JSON.stringify(this.exclude)); } catch (e) { /* 無痕視窗等 */ } },
            addExclude(id) { if (id && !this.exclude.includes(id)) { this.exclude.push(id); this.saveExclude(); } },
            removeExclude(id) { this.exclude = this.exclude.filter(x => x !== id); this.saveExclude(); },
            clearExclude() { this.exclude = []; this.saveExclude(); },
            // 排除清單視窗的搜尋結果：[{ id, name, slot, on }]
            exResults() {
                const a = this.app;
                // 服飾本體不會被換，不用列（服飾附魔石不算服飾道具，照常列出）
                return GameEquip.searchItems(a.gameItemNames.filter(x => !GameEquip.isCostumeItem(x)), this.exQuery, 50)
                    .map(x => ({ id: x[0], name: a.gameItemName(x[0]), slot: GameEquip.slotText(x), on: this.exclude.includes(x[0]) }));
            },
            // 預設排除：把符合的道具一次加入排除清單
            addPreset(kind) {
                const test = MVP_PRESETS[kind];
                const ids = this.app.gameItemNames.filter(r => test(String(r[1] || ''))).map(r => r[0]).filter(id => !this.exclude.includes(id));
                if (ids.length) { this.exclude.push(...ids); this.saveExclude(); }
                this.$message.success(this.t('ui.autoequip.presetadded', '已加入排除') + ' ' + ids.length + ' ' + this.t('ui.autoequip.presetunit', '件'));
            },
            toggleExclude(id) { if (this.exclude.includes(id)) this.removeExclude(id); else this.addExclude(id); },
            fmt(v) { return v == null ? '-' : Math.round(v).toLocaleString(); },
            // 一組的指標（分數依搜尋目標：單下傷害 / DPS）
            metricRow(m, tgt) {
                if (!m) return null;
                const avg = m.primary ? m.primary.avg : null;
                return { score: tgt === 'dps' && m.dps != null ? m.dps : avg, avg, dps: m.dps, aspd: m.aspd, cast: m.castTime, delay: m.delayTime,
                    hp: m.hp, flee: m.flee, hit: m.hit, cri: m.cri };
            },
            // 跟頁面「現在」比（套用後那一組會變成 0%）
            delta(v) {
                const b = this.current && this.current.score;
                if (!b || v == null) return '';
                const d = (v - b) / b * 100;
                if (Math.abs(d) < 0.05) return '±0%';
                return (d >= 0 ? '+' : '') + d.toFixed(1) + '%';
            },
            // 頁面目前的 HP 上限／FLEE／ASPD／HIT／CRI（條件的預設值、「目前」列）
            pageStats() {
                const a = this.app;
                return { hp: Number(a.status.MHP) || 0, flee: Number(a.attritube.FLEE) || 0, aspd: Number(a.attritube.ASPD) || 0,
                    hit: Number(a.attritube.HIT) || 0, cri: Number(a.attritube.CRI) || 0 };
            },
            toggleCond(k) {
                const c = this.cond[k];
                c.on = !c.on;
                if (c.on && !Number(c.v)) c.v = Math.floor(this.pageStats()[k]); // 第一次開：先填頁面目前的值（數字框會把空值變 0）
            },
            activeConds() { return this.COND_KEYS.filter(([k]) => this.cond[k].on && this.cond[k].v != null && this.cond[k].v !== ''); },
            minStats() { const o = {}; for (const [k] of this.activeConds()) o[k] = Number(this.cond[k].v); return o; },
            condFail(m, k) { return m && m[k] != null && this.cond[k].on && Number(m[k]) < Number(this.cond[k].v); },
            statText(k, v) { return v == null ? '-' : (k === 'hp' ? Math.round(v).toLocaleString() : (Math.round(v * 100) / 100).toString()); },
            deltaClass(v) { const b = this.current && this.current.score; return !b || v == null || Math.abs(v - b) / b < 0.0005 ? 'same' : (v > b ? 'up' : 'down'); },
            sec(v) { return v == null ? '-' : (Math.round(v * 100) / 100) + ' 秒'; },
            aspdText(v) { return v == null ? '-' : (Math.round(v * 100) / 100).toString(); },
            changes(r) {
                const list = [];
                for (const p of this.parts) {
                    const a = p.item, b = r.state[p.pi];
                    if (!b) continue;
                    if (a.id !== b.id) list.push({ part: p.label, text: this.name(a.id) + ' → ' + this.name(b.id) + (b.refine ? ' +' + b.refine : '') });
                    else if (a.id && (a.refine || 0) !== (b.refine || 0)) list.push({ part: p.label, text: this.t('ui.autoequip.refineshort', '精煉') + ' +' + (a.refine || 0) + ' → +' + (b.refine || 0) });
                    const hs = [];
                    for (let h = 0; h < 4; h++) if ((a.slots[h] || 0) !== (b.slots[h] || 0)) hs.push((h + 1) + ':' + this.name(b.slots[h]));
                    if (hs.length) list.push({ part: p.label, text: this.t('ui.autoequip.holes', '洞') + ' ' + hs.join('、') });
                    if (Array.isArray(b.affix)) {
                        const cur = p.affix || [];
                        const key = (e) => (e ? (e.EffectType ? e.EffectType.id : e.id) + '|' + (e.targetId || '') + '|' + (e.EffectType ? Number(e.EffectNumber) : e.value) : '');
                        const fs = [];
                        for (let k = 0; k < Math.max(b.affix.length, cur.length); k++) if (key(b.affix[k]) !== key(cur[k])) fs.push((k + 1) + ':' + (b.affix[k] ? this.effectText(b.affix[k]) : this.t('ui.autoequip.empty', '空')));
                        if (fs.length) list.push({ part: p.label, text: this.t('ui.autoequip.affix', '詞條') + ' ' + fs.join('、') });
                    }
                }
                return list;
            },
            async start() {
                if (!this.canStart) return;
                this.running = true; this.stopFlag = false; this.error = ''; this.out = null;
                this.phase = this.t('ui.autoequip.preparing', '準備中'); this.done = 0; this.total = 0;
                this.startedAt = Date.now(); this.elapsed = 0;
                const timer = setInterval(() => { this.elapsed = Math.floor((Date.now() - this.startedAt) / 1000); }, 500);
                try {
                    const target = this.target;
                    this.out = await search(this.app, {
                        target: this.target, deep: this.deep, quickAffix: this.quickAffix, skipRare: this.skipRare, rareLimit: this.rareLimit, maxRefine: this.maxRefine, lockItem: this.lockItem, lockHole: this.lockHole, lockAffix: this.lockAffix, exclude: this.exclude,
                        minStats: this.minStats(),
                        onProgress: (phase, done, total) => { this.phase = phase; this.done = done; this.total = total; },
                        shouldStop: () => this.stopFlag,
                    });
                    this.out.target = target;
                    if (this.out.warning) this.error = this.out.warning;
                } catch (e) {
                    if (this.stopFlag && e instanceof TrialRequestError) return;
                    console.warn('[auto-equip]', e);
                    this.error = String(e && e.message || e);
                } finally {
                    clearInterval(timer);
                    this.running = false;
                }
            },
            apply(r) {
                applyState(this.app, r.state);
                this.$message.success(this.t('ui.autoequip.applied', '已套用（可按上一步復原）'));
            },
            close() { if (!this.running) this.$emit('update:visible', false); },
        },
        template: `
<el-dialog :visible="visible" @close="close" :title="t('ui.autoequip.title', '自動配裝')" width="1520px" top="2vh" append-to-body
    :close-on-click-modal="false" :show-close="!running" custom-class="auto-equip-dialog">
  <!-- 計算中：蓋住整個對話框，中間那塊固定在畫面中間（對話框很長捲動時也看得到） -->
  <div v-if="running" class="ae-overlay">
    <div class="ae-overlay-box">
      <div class="ae-overlay-title"><i class="el-icon-loading"></i> {{ t('ui.autoequip.computing', '計算中…') }}</div>
      <div class="ae-overlay-phase">{{ phase }}<span v-if="total"> {{ done }} / {{ total }}</span></div>
      <el-progress :percentage="pct" :stroke-width="10"></el-progress>
      <div class="ae-overlay-sub">{{ t('ui.autoequip.elapsed', '已經過') }} {{ elapsed }} {{ t('ui.autoequip.sec', '秒') }}
        · {{ t('ui.autoequip.stophint', '停止後會列出目前為止最好的組合') }}</div>
      <el-button type="danger" size="medium" @click="stopFlag = true" :disabled="stopFlag">
        {{ stopFlag ? t('ui.autoequip.stopping', '停止中…') : t('ui.autoequip.stop', '停止') }}</el-button>
    </div>
  </div>
  <div class="ae-intro"><i class="el-icon-info"></i>
    {{ t('ui.autoequip.intro', '素質、敵人、Buff、主動技能請先在主畫面設定好，自動配裝只更換裝備') }}</div>
  <div class="ae-toolbar">
    <el-button size="small" icon="el-icon-setting" :disabled="running" @click="setVisible = true">{{ t('ui.autoequip.settings', '目標設定') }}</el-button>
    <div class="ae-setsum" @click="!running && (setVisible = true)">
      <span>{{ t('ui.autoequip.target', '目標') }} <b>{{ target === 'dps' ? 'DPS' : t('ui.autoequip.damage', '單下最大傷害') }}</b></span>
      <span>· {{ t('ui.autoequip.refineshort', '精煉') }} +{{ maxRefine }}</span>
      <span v-if="app.gameEquipVersion === 'twro'">· 五級武器、二級防具（頭上、衣服、披肩、靴子、盾牌）· 可升階者以 A 階試算</span>
      <span v-if="['twro','twroz'].includes(app.gameEquipVersion) && skipRare">· 略過 ≤{{ rareLimit }}% 詞條欄</span>
      <span v-if="app.gameEquipVersion === 'twro' && quickAffix">· 詞條裝快速搜尋</span>
      <span v-if="deep">· {{ t('ui.autoequip.deepshort', '深度搜尋') }}</span>
      <span v-for="ck in activeConds()" :key="ck[0]">· {{ ck[1] }} ≥ {{ statText(ck[0], cond[ck[0]].v) }}</span>
    </div>
    <el-button size="small" :disabled="running" @click="exVisible = true" icon="el-icon-remove-outline">
      {{ t('ui.autoequip.excludelist', '排除清單') }}（{{ exclude.length }}）</el-button>
    <span class="ae-spacer"></span>
    <span v-if="!supported" class="ae-warn">{{ t('ui.autoequip.unsupported', '目前的技能傷害類型還不支援自動配裝（目前支援物理、魔法）') }}</span>
    <span v-else-if="keyLocked < 1" class="ae-warn">{{ t('ui.autoequip.needlock', '請至少鎖定武器、衣服、頭上其中 1 件') }}</span>
    <el-button type="primary" size="small" :disabled="!canStart" @click="start">{{ t('ui.autoequip.start', '開始計算') }}</el-button>
  </div>
  <div class="ae-main">
      <table class="ae-table">
        <thead><tr><th>{{ t('ui.autoequip.part', '部位') }}</th><th>{{ t('ui.autoequip.item', '裝備') }}</th>
          <th v-for="h in 4" :key="h">{{ t('ui.autoequip.hole', '洞') }}{{ h }}</th>
          <th v-for="k in 5" :key="'a' + k" class="ae-affcol">{{ t('ui.autoequip.affix', '詞條') }}{{ k }}</th></tr></thead>
        <tbody>
          <tr v-for="p in parts" :key="p.pi">
            <td class="ae-part">{{ p.label }}
              <i v-if="!p.costume && hasContent(p)" class="el-icon-delete ae-clear" @click="!running && clearPart(p)"
                :title="t('ui.autoequip.clearpart', '清空這個部位（裝備、洞、詞條），可按上一步復原')"></i></td>
            <td>
              <span class="ae-lock" :class="{ on: lockItem[p.pi] }">
                <i class="ae-lockbtn" :class="[lockItem[p.pi] ? 'el-icon-lock' : 'el-icon-unlock', { key: [0,5,2].includes(p.pi), disabled: p.costume }]"
                  @click="!running && !p.costume && toggleItem(p.pi)" :title="itemLockTitle(p)"></i>
                <span class="ae-name" :class="{ 'ae-struck': isExcluded(p.item.id), link: p.item.id }" @click="showDesc(p.item.id, $event)"
                  :title="p.item.id ? t('ui.autoequip.showdesc', '查看道具說明') : ''">{{ name(p.item.id) }}</span><template v-if="p.item.id && p.item.refine"> +{{ p.item.refine }}</template>
              </span>
              <i v-if="p.item.id && !p.costume && !isExcluded(p.item.id)" class="el-icon-remove-outline ae-ex" @click="!running && addExclude(p.item.id)"
                :title="t('ui.autoequip.exclude', '排除：搜尋時不考慮這個道具')"></i>
            </td>
            <td v-for="h in 4" :key="h">
              <span v-if="!p.costume || holeLockable(p, h-1) || p.item.slots[h-1]" class="ae-lock ae-hole" :class="{ on: isLockedHole(p.pi, h-1) }">
                <i v-if="!p.costume || holeLockable(p, h-1)" class="ae-lockbtn" :class="[isLockedHole(p.pi, h-1) ? 'el-icon-lock' : 'el-icon-unlock', { disabled: !holeLockable(p, h-1) }]"
                  @click="!running && holeLockable(p, h-1) && toggleHole(p.pi, h-1)" :title="holeLockTitle(p, h-1)"></i>
                <span class="ae-name" :class="{ 'ae-struck': isExcluded(p.item.slots[h-1]), link: p.item.slots[h-1] }" @click="showDesc(p.item.slots[h-1], $event)"
                  :title="p.item.slots[h-1] ? t('ui.autoequip.showdesc', '查看道具說明') : ''">{{ p.item.slots[h-1] ? name(p.item.slots[h-1]) : '' }}</span>
              </span>
              <i v-if="(!p.costume || holeLockable(p, h-1)) && p.item.slots[h-1] && !isExcluded(p.item.slots[h-1])" class="el-icon-remove-outline ae-ex" @click="!running && addExclude(p.item.slots[h-1])"
                :title="t('ui.autoequip.exclude', '排除：搜尋時不考慮這個道具')"></i>
            </td>
            <td v-for="k in 5" :key="'a' + k" class="ae-affcol">
              <span v-if="p.affix && !p.costume" class="ae-lock ae-hole" :class="{ on: isLockedAffix(p.pi, k-1) }">
                <i class="ae-lockbtn" :class="[isLockedAffix(p.pi, k-1) ? 'el-icon-lock' : 'el-icon-unlock', { disabled: !lockItem[p.pi] }]"
                  @click="!running && toggleAffix(p.pi, k-1)"
                  :title="lockItem[p.pi] ? t('ui.autoequip.lockaffix', '鎖住這一條詞條不替換') : t('ui.autoequip.lockaffixneeditem', '要先鎖住裝備，才能鎖詞條')"></i>
                <span class="ae-name" :title="effectText(p.affix[k-1])">{{ effectText(p.affix[k-1]) }}</span>
              </span>
            </td>
          </tr>
        </tbody>
      </table>
  </div>

  <div v-if="error" class="ae-warn">{{ error }}</div>
  <div v-if="out" class="ae-results">
    <div class="ae-summary">
      {{ t('ui.autoequip.evaluated', '試算組數') }} {{ out.evaluated + out.reused }}<template v-if="out.reused">（{{ t('ui.autoequip.reused', '沿用') }} {{ out.reused }}）</template>
      <template v-if="out.warmCount"> · {{ t('ui.autoequip.warm', '接續上次配裝') }} {{ out.warmCount }} 組</template><template v-if="out.stopped">（{{ t('ui.autoequip.stopped', '已停止') }}）</template>
      · {{ t('ui.autoequip.scoreby', '排名依') }}「{{ out.target === 'dps' ? 'DPS' : t('ui.autoequip.damage', '單下最大傷害') }}」，{{ t('ui.autoequip.deltanote', '百分比是跟頁面目前的數字比') }}
          <span class="ae-spacer"></span>
      <el-radio-group v-model="showCount" size="mini">
        <el-radio-button v-for="n in [10, 20, 50, 100]" :key="n" :label="n">{{ t('ui.autoequip.showtop', '前') }} {{ n }} {{ t('ui.autoequip.showunit', '組') }}</el-radio-button>
      </el-radio-group>
    </div>
    <div v-if="current" class="ae-result ae-current">
      <div class="ae-rank">{{ t('ui.autoequip.now', '目前') }}</div>
      <div class="ae-score">
        <b>{{ fmt(current.score) }}</b> <span v-if="pageLoading" class="ae-sub">{{ t('ui.autoequip.updating', '更新中…') }}</span>
        <div class="ae-metrics">
          <span :class="{ hl: out.target !== 'dps' }"><i>{{ t('ui.autoequip.avg', '傷害') }}</i>{{ fmt(current.avg) }}</span>
          <span :class="{ hl: out.target === 'dps' }"><i>DPS</i>{{ fmt(current.dps) }}</span>
          <span><i>ASPD</i>{{ aspdText(current.aspd) }}</span>
          <span><i>{{ t('ui.autoequip.cast', '詠唱') }}</i>{{ sec(current.cast) }}</span>
          <span><i>{{ t('ui.autoequip.delay', '延遲') }}</i>{{ sec(current.delay) }}</span>
          <span v-for="ck in activeConds()" :key="ck[0]" :class="{ fail: condFail(current, ck[0]) }"><i>{{ ck[1] }}</i>{{ statText(ck[0], current[ck[0]]) }}</span>
        </div>
      </div>
      <div class="ae-changes ae-sub">{{ t('ui.autoequip.nowdesc', '頁面上目前的裝備（套用某一組後會跟著更新）') }}</div>
      <div></div>
    </div>
    <div v-for="(r, i) in out.results.slice(0, showCount)" :key="i" class="ae-result">
      <div class="ae-rank">#{{ i + 1 }}</div>
      <div class="ae-score">
        <b>{{ fmt(r.value != null ? r.value : r.score) }}</b> <span class="ae-delta" :class="deltaClass(r.value != null ? r.value : r.score)">{{ delta(r.value != null ? r.value : r.score) }}</span>
        <span v-if="r.ok === false" class="ae-failtag">{{ t('ui.autoequip.notmet', '未達條件') }}</span>
        <div class="ae-metrics">
          <span :class="{ hl: out.target !== 'dps' }"><i>{{ t('ui.autoequip.avg', '傷害') }}</i>{{ fmt(r.metrics.primary.avg) }}</span>
          <span :class="{ hl: out.target === 'dps' }"><i>DPS</i>{{ fmt(r.metrics.dps) }}</span>
          <span><i>ASPD</i>{{ aspdText(r.metrics.aspd) }}</span>
          <span><i>{{ t('ui.autoequip.cast', '詠唱') }}</i>{{ sec(r.metrics.castTime) }}</span>
          <span><i>{{ t('ui.autoequip.delay', '延遲') }}</i>{{ sec(r.metrics.delayTime) }}</span>
          <span v-for="ck in activeConds()" :key="ck[0]" :class="{ fail: condFail(r.metrics, ck[0]) }"><i>{{ ck[1] }}</i>{{ statText(ck[0], r.metrics[ck[0]]) }}</span>
        </div>
      </div>
      <div class="ae-changes">
        <div v-for="(c, k) in changes(r)" :key="k"><span class="ae-cpart">{{ c.part }}</span> {{ c.text }}</div>
        <div v-if="!changes(r).length" class="ae-sub">{{ t('ui.autoequip.nochange', '與目前相同') }}</div>
      </div>
      <el-button size="mini" type="success" plain :disabled="!changes(r).length" @click="apply(r)">{{ changes(r).length ? t('ui.autoequip.apply', '套用') : t('ui.autoequip.appliednow', '使用中') }}</el-button>
    </div>
  </div>
  <el-dialog :visible.sync="setVisible" :title="t('ui.autoequip.settings', '目標設定')" width="420px" append-to-body custom-class="ae-settings-dialog">
    <div class="ae-side-title">{{ t('ui.autoequip.target', '目標') }}</div>
    <el-radio-group v-model="target" size="small" class="ae-target">
      <el-radio-button label="damage">{{ t('ui.autoequip.damage', '單下最大傷害') }}</el-radio-button>
      <el-radio-button label="dps">DPS</el-radio-button>
    </el-radio-group>
    <div v-if="['twro','twroz'].includes(app.gameEquipVersion)">
      <div class="ae-side-title">隨機詞條</div>
      <el-checkbox v-model="skipRare" :disabled="running">不考慮低機率詞條</el-checkbox>
      <div v-if="skipRare" style="margin:6px 0">整欄出現率 ≤ <el-input-number v-model="rareLimit" :min="0" :max="100" :precision="0" size="mini" :disabled="running" @change="v => { if (v == null) rareLimit = 30 }"></el-input-number> %</div>
      <div class="ae-sub">只看整欄出現率。固定欄、未標示機率及已鎖定的詞條保留。</div>
    </div>
    <div v-if="app.gameEquipVersion === 'twro'">
      <el-checkbox v-model="quickAffix" :disabled="running">詞條裝快速搜尋</el-checkbox>
      <div class="ae-sub">有詞條裝的部位保留全部詞條裝，另選最多 24 件其他裝備，可能漏掉部分套裝。未勾選時完整預篩。</div>
    </div>
    <el-checkbox v-model="deep" size="mini">{{ t('ui.autoequip.deep', '深度搜尋（較慢）') }}</el-checkbox>
    <div class="ae-sub">{{ t('ui.autoequip.deepwalk', '保留更多候選，試算三件組合與暫時降低分數的換法，可能需要較長時間') }}</div>
    <div class="ae-side-title">{{ t('ui.autoequip.maxrefine', '最大精煉值') }}</div>
    <div class="ae-cond"><span>{{ t('ui.autoequip.refineto', '換上的裝備精煉到') }}</span>
      <el-input-number v-model="maxRefine" size="mini" :min="0" :max="20" :step="1" step-strictly></el-input-number></div>
    <div class="ae-sub">{{ t('ui.autoequip.refinenote', '武器、防具用這個值；影子、可精煉的飾品最多 +10；身上沒鎖住的裝備也會調成這個值，鎖住的維持原本精煉') }}</div>
    <div class="ae-side-title">{{ t('ui.autoequip.conditions', '條件（最低值）') }}</div>
    <div class="ae-conds">
      <div v-for="ck in COND_KEYS" :key="ck[0]" class="ae-cond" :class="{ on: cond[ck[0]].on }">
        <el-checkbox :value="cond[ck[0]].on" @change="toggleCond(ck[0])">{{ ck[1] }} ≥</el-checkbox>
        <el-input-number v-model="cond[ck[0]].v" size="mini" :controls="false" :min="0" :disabled="!cond[ck[0]].on"
          :placeholder="statText(ck[0], pageStats()[ck[0]])"></el-input-number>
      </div>
      <div class="ae-sub">{{ t('ui.autoequip.condnote', '沒達到的組合會排在後面；結果裡紅字表示沒達到') }}</div>
    </div>
    <span slot="footer"><el-button type="primary" size="small" @click="setVisible = false">{{ t('ui.common.ok', '確定') }}</el-button></span>
  </el-dialog>
  <el-dialog :visible.sync="exVisible" :title="t('ui.autoequip.excludelist', '排除清單') + '（' + exclude.length + '）'" width="560px" append-to-body
      custom-class="ae-exclude-dialog">
    <div class="ae-sub">{{ t('ui.autoequip.excludehint', '排除的裝備、卡片、附魔在計算時不會考慮（鎖住的除外）；也可以在部位表按道具旁的 ⊖ 加入') }}</div>
    <div class="ae-expreset"><span class="ae-sub">{{ t('ui.autoequip.preset', '預設排除') }}</span>
      <el-button size="mini" plain icon="el-icon-plus" @click="addPreset('egg')">{{ t('ui.autoequip.presetegg', '所有 MVP 寵物蛋') }}</el-button>
      <el-button size="mini" plain icon="el-icon-plus" @click="addPreset('card')">{{ t('ui.autoequip.presetcard', 'MVP 卡片') }}</el-button>
      <el-button size="mini" plain icon="el-icon-plus" @click="addPreset('rare')">{{ t('ui.autoequip.presetrare', '稀有裝備') }}</el-button></div>
    <el-input v-model="exQuery" size="small" clearable prefix-icon="el-icon-search" class="ae-exsearch"
        :placeholder="t('ui.autoequip.exsearch', '輸入名稱或 ID 搜尋道具')"></el-input>
    <div v-if="exQuery.trim()" class="ae-exresults themed-scrollbar">
      <div v-if="!exResults().length" class="ae-sub">{{ t('ui.autoequip.exnone', '找不到符合的道具') }}</div>
      <div v-for="r in exResults()" :key="r.id" class="ae-exrow" :class="{ on: r.on }">
        <span class="ae-exname link" @click="showDesc(r.id, $event)">{{ r.name }}</span>
        <span class="ae-sub">{{ r.id }}</span><span class="ae-sub">{{ r.slot }}</span>
        <el-button size="mini" :type="r.on ? 'danger' : ''" plain @click="toggleExclude(r.id)">
          {{ r.on ? t('ui.autoequip.unexclude', '取消排除') : t('ui.autoequip.addexclude', '排除') }}</el-button>
      </div>
    </div>
    <div class="ae-side-title">{{ t('ui.autoequip.excluded', '已排除') }}
      <el-button v-if="exclude.length" type="text" size="mini" @click="clearExclude">{{ t('ui.autoequip.clearexclude', '全部取消') }}</el-button></div>
    <div class="ae-exlist themed-scrollbar">
      <span v-if="!exclude.length" class="ae-sub">{{ t('ui.autoequip.exempty', '目前沒有排除的道具') }}</span>
      <span v-for="id in exclude" :key="id" class="ae-exchip" :title="'#' + id">{{ name(id) }}
        <i class="el-icon-close" @click="removeExclude(id)" :title="t('ui.autoequip.unexclude', '取消排除')"></i></span>
    </div>
  </el-dialog>
</el-dialog>`,
    });

    global.AutoEquip = { Trial, SUPPORTED_DAMAGE_TYPES, search, canEquip, SEARCH_PARTS, applyState };
})(typeof window !== 'undefined' ? window : globalThis);

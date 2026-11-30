/*
 * 瀏覽器版的最小 Lua 5.1 bytecode 讀取器（只支援「建表」指令），給「上傳自己語言的 iteminfo」用。
 * 檔案只在使用者自己的瀏覽器解析，不會上傳到任何伺服器。
 * 與 worker/tools/lua51-bytecode.mjs 同一套邏輯（那邊是 Node 版，用在預轉）。
 *
 *   const globals = Lua51Bytecode.run(new Uint8Array(arrayBuffer));   // Map
 *   Lua51Bytecode.readItemInfo(uint8) → { items: Map<id, { name, lines[] }> }
 */
(function () {
    const OP = { MOVE: 0, LOADK: 1, LOADBOOL: 2, LOADNIL: 3, GETGLOBAL: 5, GETTABLE: 6, SETGLOBAL: 7,
        SETTABLE: 9, NEWTABLE: 10, UNM: 18, RETURN: 30, SETLIST: 34, CLOSURE: 36 };

    function reader(bytes) {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let pos = 0;
        return {
            get pos() { return pos; }, set pos(v) { pos = v; },
            byte() { return bytes[pos++]; },
            int() { const v = dv.getInt32(pos, true); pos += 4; return v; },
            uint() { const v = dv.getUint32(pos, true); pos += 4; return v; },
            num() { const v = dv.getFloat64(pos, true); pos += 8; return v; },
            str() {
                const n = dv.getUint32(pos, true); pos += 4;
                if (n === 0) return null;
                const s = bytes.subarray(pos, pos + n - 1); // 去掉結尾 \0
                pos += n;
                return s;
            },
        };
    }

    function readFunction(r) {
        const f = {};
        f.source = r.str();
        r.int(); r.int();
        f.nups = r.byte(); f.numparams = r.byte(); f.isVararg = r.byte(); f.maxStack = r.byte();
        const ncode = r.int();
        f.code = new Uint32Array(ncode);
        for (let i = 0; i < ncode; i++) f.code[i] = r.uint();
        const nk = r.int();
        f.k = new Array(nk);
        for (let i = 0; i < nk; i++) {
            const t = r.byte();
            if (t === 0) f.k[i] = null;
            else if (t === 1) f.k[i] = r.byte() !== 0;
            else if (t === 3) f.k[i] = r.num();
            else if (t === 4) f.k[i] = r.str();
            else throw new Error('未知常數型別 ' + t);
        }
        const np = r.int();
        f.protos = [];
        for (let i = 0; i < np; i++) f.protos.push(readFunction(r));
        const nline = r.int(); r.pos += nline * 4;
        const nloc = r.int();
        for (let i = 0; i < nloc; i++) { r.str(); r.int(); r.int(); }
        const nupv = r.int();
        for (let i = 0; i < nupv; i++) r.str();
        return f;
    }

    const latin1 = (b) => { let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return s; };
    const keyOf = (v) => (v instanceof Uint8Array ? latin1(v) : v);

    function loadChunk(bytes) {
        if (bytes[0] !== 0x1b || latin1(bytes.subarray(1, 4)) !== 'Lua' || bytes[4] !== 0x51) throw new Error('不是 Lua 5.1 bytecode（.lub）');
        if (bytes[6] !== 1 || bytes[7] !== 4 || bytes[8] !== 4 || bytes[9] !== 4 || bytes[10] !== 8 || bytes[11] !== 0) throw new Error('不支援的 bytecode 格式');
        const r = reader(bytes);
        r.pos = 12;
        return readFunction(r);
    }

    function runMain(fn) {
        const globals = new Map();
        const R = new Array(Math.max(fn.maxStack, 1)).fill(null);
        const RK = (x) => (x >= 256 ? fn.k[x - 256] : R[x]);
        const code = fn.code;
        for (let pc = 0; pc < code.length; pc++) {
            const ins = code[pc];
            const op = ins & 0x3f, A = (ins >>> 6) & 0xff, C = (ins >>> 14) & 0x1ff, B = (ins >>> 23) & 0x1ff, Bx = ins >>> 14;
            switch (op) {
                case OP.MOVE: R[A] = R[B]; break;
                case OP.LOADK: R[A] = fn.k[Bx]; break;
                case OP.LOADBOOL: R[A] = B !== 0; if (C) pc++; break;
                case OP.LOADNIL: for (let i = A; i <= B; i++) R[i] = null; break;
                case OP.GETGLOBAL: R[A] = globals.has(keyOf(fn.k[Bx])) ? globals.get(keyOf(fn.k[Bx])) : null; break;
                case OP.SETGLOBAL: globals.set(keyOf(fn.k[Bx]), R[A]); break;
                case OP.GETTABLE: R[A] = R[B] instanceof Map ? (R[B].has(keyOf(RK(C))) ? R[B].get(keyOf(RK(C))) : null) : null; break;
                case OP.SETTABLE: R[A].set(keyOf(RK(B)), RK(C)); break;
                case OP.NEWTABLE: R[A] = new Map(); break;
                case OP.UNM: R[A] = -R[B]; break;
                case OP.SETLIST: {
                    let c = C;
                    if (c === 0) c = code[++pc];
                    if (B === 0) throw new Error('SETLIST B=0 不支援');
                    const base = (c - 1) * 50;
                    for (let i = 1; i <= B; i++) R[A].set(base + i, R[A + i]);
                    break;
                }
                case OP.CLOSURE: R[A] = { closure: fn.protos[Bx] }; break;
                case OP.RETURN: return globals;
                default: throw new Error('不支援的指令 op=' + op);
            }
        }
        return globals;
    }

    const utf8 = new TextDecoder('utf-8', { fatal: true });
    const utf8Loose = new TextDecoder('utf-8');
    function decode(b) {
        if (!(b instanceof Uint8Array)) return String(b == null ? '' : b);
        let s;
        try { s = utf8.decode(b); } catch (e) { s = utf8Loose.decode(b); }
        return s.replace(/<NAVI>.*?<\/NAVI>/g, '').replace(/�/g, '');
    }

    // iteminfo（台服 tbl 或 Global 各語言檔的 tbl_string）→ Map<id, { name, lines }>；說明保留 ^RRGGBB 色碼
    function readItemInfo(bytes) {
        const g = runMain(loadChunk(bytes));
        const tbl = g.get('tbl') || g.get('tbl_string');
        if (!(tbl instanceof Map)) throw new Error('檔案裡找不到道具資料（tbl / tbl_string），請確認是 iteminfo 檔案');
        const items = new Map();
        for (const [id, e] of tbl) {
            if (!(e instanceof Map)) continue;
            const desc = e.get('identifiedDescriptionName');
            const name = decode(e.get('identifiedDisplayName')).replace(/\^[0-9a-fA-F]{6}/g, '').trim();
            const lines = desc instanceof Map ? [...desc.values()].map(decode).filter(l => l.trim() && l.trim() !== '_') : [];
            if (name) items.set(Number(id), { name, lines });
        }
        return { items };
    }

    window.Lua51Bytecode = { loadChunk, run: (bytes) => runMain(loadChunk(bytes)), readItemInfo };
})();

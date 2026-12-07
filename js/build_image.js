/*
 * 配裝圖（一圖流）：把目前配置畫成一張 PNG（素質 / 技能 / BUFF / 裝備全部 / 面板非 0 項 / 傷害），右下角壓自訂署名。
 *
 * 圖檔內嵌分享連結：PNG 的 tEXt chunk（keyword = ROCalculator，內容 = 跟「複製分享連結」同一條 #share= 網址），
 * 「讀取配置檔案」選這張圖就能直接載入配置（走分享連結同一套確認／版本切換流程）。
 * 注意：複製到剪貼簿再貼到聊天軟體，多半會被重新編碼而去掉 chunk；要保留配置請用「下載」的原檔。
 *
 * 這個檔案不碰 Vue 狀態：資料由 index.html 的 collectBuildImageData() 整理好丟進 render()。
 */
(function () {
    'use strict';

    var KEYWORD = 'ROCalculator';
    var W = 1080;
    var PAD = 28;
    var GAP = 16;
    var FONT = '"Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", "Segoe UI", sans-serif';
    var C = {
        bg: '#12141a', card: '#1b1e26', border: '#2b303c', text: '#e7e9ef', sub: '#98a0b1', dim: '#6c7385',
        gold: '#f4b840', blue: '#7cc4ff', purple: '#c49cff', green: '#6fd08c', red: '#ff7b7b', tag: '#262b36',
    };

    // 攻擊屬性文字色：同 css/styles.css 的 .elem-N（改色時兩邊一起改），無屬性 = 白
    var ELEM = ['#ffffff', '#e5533d', '#3a86d6', '#2fae8a', '#b07a3a', '#8f4fc9', '#d9a400', '#5b4a8a', '#3fb6c9', '#6f7f5f'];

    function font(size, bold) { return (bold ? 'bold ' : '') + size + 'px ' + FONT; }
    function fmt(v) { return Math.round(Number(v) || 0).toLocaleString('en-US'); }

    // 逐字折行（中英混排用字元切就夠了；英文盡量在空白處斷）
    function wrap(ctx, text, maxW) {
        text = String(text == null ? '' : text);
        if (!text) return [''];
        var out = [], line = '';
        for (var i = 0; i < text.length; i++) {
            var next = line + text[i];
            if (ctx.measureText(next).width > maxW && line) {
                var sp = line.lastIndexOf(' ');
                if (/[A-Za-z0-9]/.test(text[i]) && sp > line.length * 0.5) {
                    out.push(line.slice(0, sp));
                    line = line.slice(sp + 1) + text[i];
                } else {
                    out.push(line);
                    line = text[i] === ' ' ? '' : text[i];
                }
            } else line = next;
        }
        if (line) out.push(line);
        return out;
    }

    function roundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
    }

    // 卡片外框＋標題。回傳內容起始 y
    function card(ctx, draw, x, y, w, h, title) {
        if (draw) {
            ctx.fillStyle = C.card;
            roundRect(ctx, x, y, w, h, 10);
            ctx.fill();
            ctx.strokeStyle = C.border;
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = C.gold;
            ctx.fillRect(x + 16, y + 17, 4, 18);
            ctx.font = font(18, true);
            ctx.fillStyle = C.text;
            ctx.textBaseline = 'middle';
            ctx.fillText(title, x + 28, y + 26);
        }
        return y + 50;
    }

    // ===== 各區塊：draw=false 只量高度 =====

    // 標題列：
    //   有標題或署名 → 第一行大字「標題 - 署名」，第二行「職業  Base Lv / Job Lv」，第三行技能 → 敵人
    //   兩個都空白   → 第一行大字「職業」＋Lv，第二行技能 → 敵人
    function drawHeader(ctx, draw, d, y) {
        var head = [d.title, d.watermark].filter(function (x) { return x; }).join(' - ');
        var lvText = 'Base Lv ' + d.lv + ' / Job Lv ' + d.jlv;
        // 技能行：技能 Lv · 攻擊屬性；敵人行：名稱 ｜ 屬性 Lv ｜ 種族 ｜ 體型 ｜ 階級 ｜ DEF ｜ MDEF
        var enemy = (d.enemyInfo || []).filter(function (x) { return x; });
        var h = (head ? 124 : 92) + (enemy.length ? 28 : 0);
        if (!draw) return y + h;
        var maxW = W - PAD * 2 - 200; // 右上留給版本/日期
        ctx.textBaseline = 'alphabetic';
        if (head) {
            ctx.font = font(32, true);
            ctx.fillStyle = C.text;
            ctx.fillText(fitText(ctx, head, maxW), PAD, y + 40);
            ctx.font = font(20, true);
            ctx.fillStyle = C.gold;
            ctx.fillText(d.job || '-', PAD, y + 74);
            var jw2 = ctx.measureText(d.job || '-').width;
            ctx.font = font(17);
            ctx.fillStyle = C.sub;
            ctx.fillText(lvText, PAD + jw2 + 14, y + 74);
        } else {
            ctx.font = font(32, true);
            ctx.fillStyle = C.text;
            ctx.fillText(d.job || '-', PAD, y + 40);
            var jw = ctx.measureText(d.job || '-').width;
            ctx.font = font(18);
            ctx.fillStyle = C.sub;
            ctx.fillText(lvText, PAD + jw + 16, y + 40);
        }
        // 右上：版本＋日期
        ctx.textAlign = 'right';
        ctx.font = font(16, true);
        ctx.fillStyle = C.gold;
        ctx.fillText(d.edition, W - PAD, y + 30);
        ctx.font = font(14);
        ctx.fillStyle = C.dim;
        ctx.fillText(d.date, W - PAD, y + 52);
        ctx.textAlign = 'left';
        // 技能 → 敵人
        ctx.font = font(18);
        ctx.fillStyle = C.sub;
        var sy = y + h - 18 - (enemy.length ? 28 : 0);
        var lead = (d.skillLine || '') + (d.skillLine && d.attackElement ? '  ·  ' : '');
        ctx.fillText(fitText(ctx, lead, W - PAD * 2), PAD, sy);
        if (d.attackElement) {
            var lx = PAD + ctx.measureText(lead).width;
            ctx.fillStyle = ELEM[d.attackElementId] || ELEM[0];
            ctx.fillText(fitText(ctx, d.attackElement, W - PAD - lx), lx, sy);
        }
        if (enemy.length) {
            // 敵人名稱亮一點，其餘欄位用分隔線隔開
            ctx.font = font(16, true);
            ctx.fillStyle = C.text;
            var ex = PAD;
            var name = '⚔ ' + enemy[0];
            ctx.fillText(name, ex, sy + 28);
            ex += ctx.measureText(name).width;
            ctx.font = font(16);
            ctx.fillStyle = C.sub;
            ctx.fillText(fitText(ctx, enemy.slice(1).map(function (x) { return '  ｜  ' + x; }).join(''), W - PAD - ex), ex, sy + 28);
        }
        return y + h;
    }

    function drawDamage(ctx, draw, d, y) {
        var x = PAD, w = W - PAD * 2, h = 132;
        if (draw) {
            var g = ctx.createLinearGradient(x, y, x + w, y + h);
            g.addColorStop(0, '#2a2312');
            g.addColorStop(1, '#1b1e26');
            ctx.fillStyle = g;
            roundRect(ctx, x, y, w, h, 12);
            ctx.fill();
            ctx.strokeStyle = '#5a4a1e';
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.textBaseline = 'alphabetic';
            ctx.font = font(16);
            ctx.fillStyle = C.sub;
            ctx.fillText(d.damage.kindLabel, x + 24, y + 34);
            ctx.font = font(52, true);
            ctx.fillStyle = C.gold;
            ctx.fillText(fmt(d.damage.avg), x + 22, y + 90);
            ctx.font = font(16);
            ctx.fillStyle = C.sub;
            ctx.fillText(d.damage.rangeText || (fmt(d.damage.min) + '  ~  ' + fmt(d.damage.max)), x + 24, y + 118);
            // 右側小格：DPS / ASPD / 其他
            var boxes = d.damage.extra || [];
            var bw = 168, bx = x + w - 20 - bw * boxes.length - 10 * (boxes.length - 1);
            boxes.forEach(function (b, i) {
                var bx2 = bx + i * (bw + 10);
                ctx.fillStyle = 'rgba(255,255,255,0.04)';
                roundRect(ctx, bx2, y + 26, bw, 80, 8);
                ctx.fill();
                ctx.textAlign = 'center';
                ctx.font = font(14);
                ctx.fillStyle = C.sub;
                ctx.fillText(b.label, bx2 + bw / 2, y + 54);
                ctx.font = font(24, true);
                ctx.fillStyle = C.text;
                ctx.fillText(b.value, bx2 + bw / 2, y + (b.note ? 80 : 88));
                if (b.note) {
                    ctx.font = font(12);
                    ctx.fillStyle = b.warn ? C.gold : C.sub;
                    ctx.fillText(b.note, bx2 + bw / 2, y + 99);
                }
                ctx.textAlign = 'left';
            });
        }
        return y + h;
    }

    // minH：同一列的卡片拉成一樣高
    function drawStats(ctx, draw, d, x, y, w, minH) {
        var rows = d.stats;
        var colW = (w - 32) / 2;
        var half = Math.ceil(rows.length / 2);
        // 有推算HPSP時，素質最上面先列一行目前的最大 HP / SP
        var hpH = d.hpsp ? 30 : 0;
        var h = Math.max(50 + hpH + half * 30 + 14, minH || 0);
        var cy = card(ctx, draw, x, y, w, h, d.labels.stats);
        if (draw) {
            ctx.textBaseline = 'middle';
            if (d.hpsp) {
                [['HP', d.hpsp.hp], ['SP', d.hpsp.sp]].forEach(function (p, i) {
                    var cx = x + 16 + i * colW, ry = cy + 10;
                    ctx.font = font(15, true);
                    ctx.fillStyle = C.blue;
                    ctx.fillText(p[0], cx, ry);
                    ctx.font = font(15);
                    ctx.fillStyle = C.text;
                    ctx.fillText(Number(p[1] || 0).toLocaleString('en-US'), cx + 46, ry);
                });
                cy += hpH;
            }
            rows.forEach(function (r, i) {
                var cx = x + 16 + (i < half ? 0 : colW);
                var ry = cy + (i % half) * 30 + 10;
                ctx.font = font(15, true);
                ctx.fillStyle = r.trait ? C.purple : C.blue;
                ctx.fillText(r.key, cx, ry);
                ctx.font = font(15);
                ctx.fillStyle = C.text;
                var base = String(r.base);
                ctx.fillText(base, cx + 46, ry);
                if (r.bonus) {
                    var bw = ctx.measureText(base).width;
                    ctx.fillStyle = r.bonus > 0 ? C.green : C.red;
                    ctx.fillText((r.bonus > 0 ? '+' : '') + r.bonus, cx + 46 + bw + 6, ry);
                }
            });
        }
        return y + h;
    }

    // 標籤卡（BUFF / 消耗品）：一個項目一顆膠囊，橫向排滿再換行，項目多也不會拉成一長條
    function fitText(ctx, text, maxW) {
        if (ctx.measureText(text).width <= maxW) return text;
        var s = text;
        while (s.length > 1 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
        return s + '…';
    }
    function drawChips(ctx, draw, title, items, x, y, w, color, minH) {
        var CH = 26, GX = 6, GY = 6, PX = 10, innerW = w - 32;
        ctx.font = font(14);
        var chips = [], cx = 0, row = 0;
        items.forEach(function (s) {
            var text = fitText(ctx, String(s), innerW - PX * 2);
            var cw = ctx.measureText(text).width + PX * 2;
            if (cx && cx + cw > innerW) { row++; cx = 0; }
            chips.push({ text: text, x: cx, row: row, w: cw });
            cx += cw + GX;
        });
        var rows = chips.length ? row + 1 : 1;
        var h = Math.max(50 + rows * (CH + GY) - GY + 16, minH || 0);
        var cy = card(ctx, draw, x, y, w, h, title);
        if (!draw) return y + h;
        ctx.textBaseline = 'middle';
        ctx.font = font(14);
        if (!chips.length) {
            ctx.fillStyle = C.dim;
            ctx.fillText('-', x + 16, cy + CH / 2);
            return y + h;
        }
        chips.forEach(function (c) {
            var px = x + 16 + c.x, py = cy + c.row * (CH + GY);
            ctx.fillStyle = C.tag;
            roundRect(ctx, px, py, c.w, CH, 13);
            ctx.fill();
            ctx.fillStyle = color || C.text;
            ctx.fillText(c.text, px + PX, py + CH / 2 + 1);
        });
        return y + h;
    }

    // 裝備：每個部位一塊（部位標籤 + 名稱，底下武器資訊、卡片/附魔、詞條效果）
    function drawEquip(ctx, draw, d, x, y, w, minH) {
        var tagW = 86, textX = x + 16 + tagW + 10, textW = w - (textX - x) - 16;
        var blocks = d.equip.map(function (p) {
            var rows = [];
            ctx.font = font(15, true);
            var empty = !(p.slots && p.slots.length) && !(p.affix && p.affix.length) && !(p.notes && p.notes.length) && !(p.info && p.info.length);
            if (p.title || empty) wrap(ctx, p.title || '-', textW).forEach(function (l) { rows.push({ text: l, kind: 'title' }); });
            ctx.font = font(14);
            (p.info || []).forEach(function (s) { wrap(ctx, s, textW).forEach(function (l) { rows.push({ text: l, kind: 'info' }); }); });
            (p.slots || []).forEach(function (s) { wrap(ctx, '◆ ' + s, textW).forEach(function (l) { rows.push({ text: l, kind: 'slot' }); }); });
            (p.affix || []).forEach(function (s) { wrap(ctx, '✦ ' + s, textW).forEach(function (l) { rows.push({ text: l, kind: 'affix' }); }); });
            (p.notes || []).forEach(function (s) { wrap(ctx, s, textW).forEach(function (l) { rows.push({ text: l, kind: 'note' }); }); });
            var bh = rows.reduce(function (a, r) { return a + (r.kind === 'title' ? 22 : 20); }, 0) + 10;
            return { p: p, rows: rows, h: Math.max(bh, 32) };
        });
        var h = blocks.length ? 50 + blocks.reduce(function (a, b) { return a + b.h; }, 0) + 10 : 50 + 34;
        h = Math.max(h, minH || 0);
        var cy = card(ctx, draw, x, y, w, h, d.labels.equip);
        if (!draw) return y + h;
        if (!blocks.length) {
            ctx.font = font(15);
            ctx.fillStyle = C.dim;
            ctx.textBaseline = 'middle';
            ctx.fillText('-', x + 16, cy + 8);
            return y + h;
        }
        var by = cy - 4;
        blocks.forEach(function (b, bi) {
            if (bi) {
                ctx.strokeStyle = C.border;
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(x + 16, by);
                ctx.lineTo(x + w - 16, by);
                ctx.stroke();
            }
            // 部位標籤
            ctx.fillStyle = C.tag;
            roundRect(ctx, x + 16, by + 6, tagW, 22, 5);
            ctx.fill();
            ctx.font = font(13);
            ctx.fillStyle = C.sub;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(wrap(ctx, b.p.label, tagW - 8)[0], x + 16 + tagW / 2, by + 17);
            ctx.textAlign = 'left';
            var ry = by + 17;
            b.rows.forEach(function (r) {
                if (r.kind === 'title') { ctx.font = font(15, true); ctx.fillStyle = C.text; }
                else {
                    ctx.font = font(14);
                    ctx.fillStyle = r.kind === 'slot' ? C.blue : r.kind === 'affix' ? C.purple : r.kind === 'info' ? C.gold : C.green;
                }
                ctx.fillText(r.text, textX, ry);
                ry += r.kind === 'title' ? 22 : 20;
            });
            by += b.h;
        });
        return y + h;
    }

    // 面板：非 0 項。跟裝備並排時單欄由上而下；單獨一列時分 3 欄
    function drawPanel(ctx, draw, d, x, y, w, cols, minH, rows, title) {
        var colW = (w - 32) / cols;
        var items = [];
        rows.forEach(function (r) {
            if (r.header) { items.push({ label: r.label, value: '', header: true }); return; }
            items.push({ label: r.label, value: r.value });
            (r.subs || []).forEach(function (s) { items.push({ label: '', value: s, sub: true }); });
        });
        var cells = items.map(function (it) {
            ctx.font = font(14);
            var text = it.header ? it.label : it.sub ? '　└ ' + it.value : it.label + '：' + it.value;
            var lines = wrap(ctx, text, colW - 14);
            return { it: it, lines: lines, h: lines.length * 21 + 4 + (it.header ? 12 : 0) };
        });
        var total = cells.reduce(function (a, c) { return a + c.h; }, 0);
        // 每欄容量 = 總高度 / 欄數，以一行（25px）為單位無條件進位；放不下就換下一欄（子項跟著母項，不拆欄）
        var unit = 25, cap = Math.ceil(total / cols / unit) * unit, colsCells = [[]], acc = 0;
        cells.forEach(function (c) {
            if (acc && acc + c.h > cap + 1 && colsCells.length < cols && !c.it.sub) { colsCells.push([]); acc = 0; }
            colsCells[colsCells.length - 1].push(c);
            acc += c.h;
        });
        var colH = colsCells.map(function (cc) { return cc.reduce(function (a, c) { return a + c.h; }, 0); });
        var h = Math.max(50 + Math.max.apply(null, colH.concat([24])) + 12, minH || 0);
        var cy = card(ctx, draw, x, y, w, h, title);
        if (!draw) return y + h;
        ctx.textBaseline = 'middle';
        if (!cells.length) {
            ctx.font = font(15);
            ctx.fillStyle = C.dim;
            ctx.fillText('-', x + 16, cy + 8);
            return y + h;
        }
        colsCells.forEach(function (cc, ci) {
            var cx = x + 16 + ci * colW, ry = cy + 6;
            cc.forEach(function (c) {
                if (c.it.header) {
                    // 分段小標題（例：詠唱 & 延遲）：上方留白＋分隔線
                    ry += 8;
                    ctx.strokeStyle = C.border;
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    ctx.moveTo(cx, ry - 8);
                    ctx.lineTo(cx + colW - 24, ry - 8);
                    ctx.stroke();
                    ctx.font = font(14, true);
                    ctx.fillStyle = C.gold;
                    ctx.fillText(c.lines[0], cx, ry + 4);
                    ry += c.h - 8;
                    return;
                }
                c.lines.forEach(function (l, li) {
                    if (c.it.sub) { ctx.font = font(14); ctx.fillStyle = C.sub; ctx.fillText(l, cx, ry); }
                    else if (li === 0) {
                        // 標籤灰、數值亮
                        var k = c.it.label + '：';
                        ctx.font = font(14);
                        ctx.fillStyle = C.sub;
                        if (l.indexOf(k) === 0) {
                            ctx.fillText(k, cx, ry);
                            ctx.fillStyle = C.text;
                            ctx.font = font(14, true);
                            ctx.fillText(l.slice(k.length), cx + ctx.measureText(k).width, ry);
                        } else ctx.fillText(l, cx, ry);
                    } else { ctx.font = font(14, true); ctx.fillStyle = C.text; ctx.fillText(l, cx, ry); }
                    ry += 21;
                });
                ry += 4;
            });
        });
        return y + h;
    }

    function drawFooter(ctx, draw, d, y) {
        var h = 54;
        if (draw) {
            ctx.textBaseline = 'middle';
            ctx.font = font(13);
            ctx.fillStyle = C.dim;
            ctx.fillText(d.footer, PAD, y + h / 2);
        }
        return y + h;
    }

    // 右下角職業剪影：取走路圖第 1 格的輪廓，填成金色半透明，像素放大（不平滑），腳踩在圖片底邊
    function drawSilhouette(ctx, d, H) {
        var s = d.silhouette;
        if (!s || !s.img) return;
        var scale = 3;
        var fw = s.w, fh = s.h;
        var off = document.createElement('canvas');
        off.width = fw;
        off.height = fh;
        var o = off.getContext('2d');
        o.drawImage(s.img, 0, 0, fw, fh, 0, 0, fw, fh);
        o.globalCompositeOperation = 'source-in';
        o.fillStyle = C.gold;
        o.fillRect(0, 0, fw, fh);
        ctx.save();
        ctx.globalAlpha = 0.16;
        ctx.imageSmoothingEnabled = false;
        var dw = fw * scale, dh = fh * scale;
        ctx.drawImage(off, W - PAD - dw + 10, H - dh - 4, dw, dh);
        ctx.restore();
    }

    // 一列並排的卡片：先量高度取最高，再全部用同一高度畫。cells = [{ w, fn(ctx, draw, x, y, w, minH) }]
    function row(ctx, draw, cells, y) {
        if (!cells.length) return y;
        var fixed = cells.reduce(function (a, c) { return a + (c.w || 0); }, 0);
        var flex = cells.filter(function (c) { return !c.w; }).length;
        var free = W - PAD * 2 - GAP * (cells.length - 1) - fixed;
        var widths = cells.map(function (c) { return c.w || free / flex; });
        var maxH = 0;
        cells.forEach(function (c, i) { maxH = Math.max(maxH, c.fn(ctx, false, 0, y, widths[i], 0) - y); });
        if (draw) {
            var x = PAD;
            cells.forEach(function (c, i) { c.fn(ctx, true, x, y, widths[i], maxH); x += widths[i] + GAP; });
        }
        return y + maxH + GAP;
    }

    // 版面：標題 → 傷害 → [素質 | BUFF | 消耗品] → [裝備 | 面板(單欄) | 詠唱&延遲+生存(單欄)] → 頁尾
    function layout(ctx, draw, d, opt) {
        var y = PAD - 8;
        y = drawHeader(ctx, draw, d, y);
        if (opt.damage && d.damage) y = drawDamage(ctx, draw, d, y) + GAP;

        var r2 = [];
        if (opt.stats) r2.push({ w: (opt.buffs ? 300 : 0), fn: function (c, dr, x, yy, w, mh) { return drawStats(c, dr, d, x, yy, w, mh); } });
        if (opt.buffs) {
            r2.push({ fn: function (c, dr, x, yy, w, mh) { return drawChips(c, dr, d.labels.buffs, d.buffs, x, yy, w, C.green, mh); } });
            if (d.consumables.length) r2.push({ fn: function (c, dr, x, yy, w, mh) { return drawChips(c, dr, d.labels.consumables, d.consumables, x, yy, w, C.text, mh); } });
        }
        y = row(ctx, draw, r2, y);

        var r3 = [];
        // 三欄：裝備 480、面板（剩下的寬度）、右欄 236 = 詠唱&延遲 疊在 生存 上面
        var surv = opt.panel && d.survival && d.survival.length;
        var cast = opt.panel && d.cast && d.cast.length;
        if (opt.equip) r3.push({ w: (opt.panel ? (surv || cast ? 480 : 600) : 0), fn: function (c, dr, x, yy, w, mh) { return drawEquip(c, dr, d, x, yy, w, mh); } });
        if (opt.panel) r3.push({ fn: function (c, dr, x, yy, w, mh) { return drawPanel(c, dr, d, x, yy, w, opt.equip ? 1 : 3, mh, d.panel, d.labels.panel); } });
        if (surv || cast) r3.push({ w: 236, fn: function (c, dr, x, yy, w, mh) {
            var cards = [];
            if (cast) cards.push([d.cast, d.labels.cast]);
            if (surv) cards.push([d.survival, d.labels.survival]);
            // 上面的卡照內容高度，最後一張拉到跟整列同高
            var cy = yy;
            cards.forEach(function (cd, i) {
                var last = i === cards.length - 1;
                var end = drawPanel(c, dr, d, x, cy, w, 1, last ? mh - (cy - yy) : 0, cd[0], cd[1]);
                cy = last ? end : end + GAP;
            });
            return cy;
        } });
        y = row(ctx, draw, r3, y);

        return drawFooter(ctx, draw, d, y - GAP + 4);
    }

    // 回傳 canvas。scale = 輸出倍率（2 = 高解析，聊天軟體縮圖也清楚）
    function render(d, opt, scale) {
        scale = scale || 2;
        var measure = document.createElement('canvas').getContext('2d');
        var H = Math.ceil(layout(measure, false, d, opt));
        var canvas = document.createElement('canvas');
        canvas.width = W * scale;
        canvas.height = H * scale;
        var ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);
        ctx.fillStyle = C.bg;
        ctx.fillRect(0, 0, W, H);
        layout(ctx, true, d, opt);
        drawSilhouette(ctx, d, H);
        return canvas;
    }

    // ===== PNG tEXt chunk =====
    var CRC_TABLE = (function () {
        var t = new Uint32Array(256);
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            t[n] = c >>> 0;
        }
        return t;
    })();
    function crc32(bytes) {
        var c = 0xffffffff;
        for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    }
    var PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
    function isPng(bytes) {
        for (var i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return false;
        return true;
    }
    function latin1(str) {
        var out = new Uint8Array(str.length);
        for (var i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
        return out;
    }

    // 在 IEND 前插入 tEXt chunk（text 必須是 ASCII；分享網址本來就是）
    async function embedText(blob, text) {
        var src = new Uint8Array(await blob.arrayBuffer());
        if (!isPng(src)) return blob;
        var data = latin1(KEYWORD + '\0' + text);
        var type = latin1('tEXt');
        var chunk = new Uint8Array(12 + data.length);
        var dv = new DataView(chunk.buffer);
        dv.setUint32(0, data.length);
        chunk.set(type, 4);
        chunk.set(data, 8);
        var crcIn = new Uint8Array(4 + data.length);
        crcIn.set(type, 0);
        crcIn.set(data, 4);
        dv.setUint32(8 + data.length, crc32(crcIn));
        var iend = src.length - 12; // IEND 固定 12 bytes 在最後
        var out = new Uint8Array(src.length + chunk.length);
        out.set(src.subarray(0, iend), 0);
        out.set(chunk, iend);
        out.set(src.subarray(iend), iend + chunk.length);
        return new Blob([out], { type: 'image/png' });
    }

    // 讀圖片裡的分享網址；沒有 = null
    var MAX_FILE = 30 * 1024 * 1024;   // 配裝圖實際約 0.3~1MB
    var MAX_TEXT = 256 * 1024;         // 內嵌連結實際約 2~3KB
    async function readText(file) {
        if (!file || file.size > MAX_FILE) return null;
        var bytes = new Uint8Array(await file.arrayBuffer());
        if (!isPng(bytes)) return null;
        var dv = new DataView(bytes.buffer);
        var p = 8;
        while (p + 12 <= bytes.length) {
            var len = dv.getUint32(p);
            var type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
            if (p + 12 + len > bytes.length) break; // 長度欄位被竄改／檔案不完整
            if (type === 'tEXt' && len <= MAX_TEXT) {
                var body = bytes.subarray(p + 8, p + 8 + len);
                var z = body.indexOf(0);
                var key = '';
                for (var i = 0; i < z; i++) key += String.fromCharCode(body[i]);
                if (key === KEYWORD) {
                    var s = '';
                    for (var j = z + 1; j < body.length; j++) s += String.fromCharCode(body[j]);
                    // 只接受「網址 + #share=編碼」這種純 ASCII 文字，其他一律當沒有
                    return /^[!-~]+$/.test(s) && s.indexOf('#share=') >= 0 ? s : null;
                }
            }
            if (type === 'IEND') break;
            p += 12 + len;
        }
        return null;
    }

    function isPngFile(file) {
        return !!file && (file.type === 'image/png' || /\.png$/i.test(file.name || ''));
    }

    function toBlob(canvas) {
        return new Promise(function (res, rej) { canvas.toBlob(function (b) { b ? res(b) : rej(new Error('toBlob')); }, 'image/png'); });
    }

    window.BuildImage = { render: render, embedText: embedText, readText: readText, isPngFile: isPngFile, toBlob: toBlob };
})();

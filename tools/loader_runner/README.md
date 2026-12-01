# 載入畫面職業走路剪影

產生 `img/loader/{zero,ro}/*.png` 和 `js/loader_runner_data.js`。

1. 從遊戲 GRF 解出素材到工作資料夾 `<work>`（路徑保留 `data\sprite\...`）：
   - 台服 data.grf / Zero data.grf（0x300 版）：`python grf.py extract <grf> <work>\ro <regex>`
   - 台服 data0.grf（0x102 舊加密版）：`python grf102.py extract <grf> <work>\ro <regex>`
   - Zero 的身體放 `<work>\zero`；頭部一律用 `<work>\ro`（Zero 的頭部檔有加密讀不到）
2. `python build_loader.py <work> <專案根目錄>`

職業清單在 build_loader.py 的 ZERO（進階二轉）與 RO4（四轉）；髮型以固定亂數種子挑選。

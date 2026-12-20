# 椰林大道的最後一次 Commit

台大背景的 AI 偵探遊戲。審問三位關係人，找出刪光專案的人。

```
case/case.json     案件檔（真相、事實、證物、嫌疑人規則、評分）
case/offline_lines.json  預寫台詞（離線模式與 AI 失敗時的降級回覆）
worker/            Cloudflare Worker：AI 嫌疑人、裁判、防洩漏（部署到 Workers）
docs/              前端（部署到 GitHub Pages，資料夾名稱必須是 docs 或 repo 根目錄）
scripts/           同步腳本
```

## 本機試玩

```bash
cd worker
npm test                  # 33 項測試（不會呼叫真正的 API）
npm run sync:frontend     # 修改 worker/src 或 case.json 後都要重跑
npm run serve             # http://localhost:8080 ，API_BASE 留空 = 離線模式
```

## 部署

1. Worker：`cd worker && npm install`，設定 `wrangler.toml` 的 `GEMINI_MODEL` 與 `ALLOWED_ORIGIN`，
   `npx wrangler secret put GEMINI_API_KEY`、`npx wrangler secret put STATE_SECRET`，`npm run deploy`。
2. 把 Worker 網址填進 `docs/config.js` 的 `API_BASE`。
3. `npm run sync:frontend` 後 push，GitHub → Settings → Pages → Deploy from a branch → `/docs`。

## 修改預寫台詞

台詞每一句都會被 `npm test` 檢查：不能洩漏尚未解鎖的內容、`says` 只能列出該階段允許說的事實。
測試失敗時會列出是哪一句、哪個狀態、撞到哪段鎖定文字。改完台詞後請執行 `npm run sync:frontend`。

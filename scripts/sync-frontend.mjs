// 把離線模式需要的引擎與案件檔複製到 docs/vendor/。
// 引擎只有一份（worker/src），前端的複本一律由這支腳本產生，不要手改 docs/vendor/。
// 用法：在 worker/ 資料夾執行 npm run sync:frontend
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'docs', 'vendor');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const modules = ['engine', 'intents', 'prompt_builder', 'suspect_agent', 'judge_agent', 'leak_check', 'offline_lines', 'game'];
for (const m of modules) cpSync(join(root, 'worker', 'src', `${m}.js`), join(out, `${m}.js`));
cpSync(join(root, 'case', 'case.json'), join(out, 'case.json'));
cpSync(join(root, 'case', 'offline_lines.json'), join(out, 'offline_lines.json'));
console.log(`synced ${modules.length} modules + case.json + offline_lines.json -> docs/vendor/`);

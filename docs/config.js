// Worker 的網址（部署後填入）。留空 = 只使用離線模式。
// 例：export const API_BASE = "https://ntu-detective-worker.<你的帳號>.workers.dev";
export const API_BASE = "https://ntu-detective-worker.ntu-detective.workers.dev";

// 場景圖與人物頭像的格式。預設使用內建的 SVG 插畫。
// 若你用圖像生成工具產出了真圖，放到 assets/scenes/<場景id>.webp、assets/avatars/<人物id>_calm.webp 與 _tense.webp
// 後改成 "webp"（缺圖時會自動退回 SVG）。
export const SCENE_EXT = "svg";
export const AVATAR_EXT = "svg";

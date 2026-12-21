// intents.js：把玩家的問題對應到 facts[].topics。
// 兩個用途：(1) 決定「哪些事實被問到」（確定性，不靠 LLM 自己回報）；(2) 當快取鍵。
// button: true 的意圖會顯示成前端的快速提問按鈕（刻意只放不洩漏線索的通用問題）。

const I = (label, keywords, button = false) => ({ label, keywords, button });

export const INTENTS = {
  alibi: I('案發當晚你在哪裡？', ['不在場', '在哪', '去哪', '去了哪', '行蹤', '當晚', '那晚', '案發', '做什麼', '幹嘛'], true),
  whereabouts: I('', ['在哪', '去哪', '行蹤', '晚上', '離開後']),
  residence: I('你住在哪裡？', ['住哪', '住在', '住宿', '宿舍', '租屋', '住校'], true),
  relationship: I('你和其他相關的人熟嗎？', ['認識', '關係', '熟', '朋友', '學長', '學妹', '講座'], true),
  aftermath: I('發現專案消失之後發生了什麼事？', ['發現', '之後', '後來', '趕到', '電話', '通報'], true),
  who_left_building: I('當晚你有看到誰進出嗎？', ['出去', '走出', '看到誰', '進出', '見到', '看見'], true),
  team: I('說說這支隊伍和這次比賽', ['隊伍', '隊員', '團隊', '作品', '椰林小導遊', '組隊'], true),

  hackathon: I('', ['黑客松', '決賽', '比賽', '評審']),
  library: I('', ['總圖', '圖書館', '念書', '讀書']),
  dorm: I('', ['宿舍']),
  deploy_key: I('', ['金鑰', 'key', 'Key', '部署', '推送', 'GitHub', 'github']),
  admin_permission: I('', ['管理員', '權限']),
  deletion_log: I('', ['稽核', '紀錄', 'log', 'IP', 'ip', '網段', '來源']),
  group_chat: I('', ['群組', '訊息', 'LINE', 'Line', '截圖', '外部帳號']),
  external_account: I('', ['外部帳號', '外部', 'Gmail', 'gmail', '信箱', '帳號']),
  file_sharing: I('', ['檔案', '分享', '傳給', '外流', '外洩', '共用雲端', '原始碼', '模型']),
  tsai_lin: I('', ['蔡', '業師', '講座', '學長']),
  internship: I('', ['實習', '推薦', '新創', '工作']),
  recommendation: I('', ['推薦', '推薦信']),
  favoritism: I('', ['偏袒', '稱讚', '業師群組', '特別看好']),
  demo_review: I('', ['demo', 'Demo', '看作品', '回饋', '講評']),
  conflict_of_interest: I('', ['利益衝突', '公平', '迴避', '申報']),
  reporting: I('', ['通報', '主辦', '回報', '申報']),
  guard_room: I('', ['管理室', '櫃台', '值班']),
  duty: I('', ['值班', '工讀', '上班', '班']),
  cctv: I('', ['監視', '錄影', '攝影機', '監控']),
  pause_recording: I('', ['暫停', '關掉', '中斷', '空白']),
  conflict_with_captain: I('', ['吵架', '爭執', '不合', '場地預約']),
  captain_whereabouts: I('', ['宵夜', '超商', '隊長去', '柏諺去', '隊長在哪', '柏諺在哪', '隊長那天', '隊長那晚', '隊長當晚', '柏諺那天', '柏諺那晚']),
  discovery: I('', ['發現', '消失', '被刪']),
};

export function detectIntents(text = '') {
  const hits = [];
  for (const [id, v] of Object.entries(INTENTS)) {
    if (v.keywords.some((k) => text.includes(k))) hits.push(id);
  }
  return hits;
}

export const isIntent = (id) => Object.prototype.hasOwnProperty.call(INTENTS, id);

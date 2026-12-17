// Accessibility and quick-fix strings (all 13 languages).
// Row order: en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi.
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  "palette.title": ["Command palette", "명령 팔레트", "コマンドパレット", "命令面板", "कमांड पैलेट", "Paleta de comandos", "Palette de commandes", "لوحة الأوامر", "Paleta de comandos", "Палитра команд", "Komut paleti", "Befehlspalette", "Bảng lệnh"],
  "settings.general.aboutText": [
    "yMux — a lightweight tmux-inspired terminal multiplexer.",
    "yMux — tmux에서 영감을 받은 가벼운 터미널 멀티플렉서.",
    "yMux — tmux にインスパイアされた軽量ターミナルマルチプレクサ。",
    "yMux — 受 tmux 启发的轻量级终端复用器。",
    "yMux — tmux से प्रेरित हल्का टर्मिनल मल्टीप्लेक्सर।",
    "yMux — un multiplexor de terminal ligero inspirado en tmux.",
    "yMux — un multiplexeur de terminaux léger inspiré de tmux.",
    "yMux — مُجمِّع طرفيات خفيف مستوحى من tmux.",
    "yMux — um multiplexador de terminal leve inspirado no tmux.",
    "yMux — лёгкий мультиплексор терминалов в духе tmux.",
    "yMux — tmux'tan esinlenen hafif bir terminal çoklayıcı.",
    "yMux — ein leichtgewichtiger, von tmux inspirierter Terminal-Multiplexer.",
    "yMux — trình ghép kênh terminal nhẹ, lấy cảm hứng từ tmux.",
  ],
  "hotkey.section": ["HotKeys", "HotKey", "HotKey", "快捷键", "हॉटकी", "HotKeys", "Raccourcis", "الاختصارات", "HotKeys", "Горячие клавиши", "Kısayollar", "HotKeys", "Phím tắt"],
  "diff.binShort": ["bin", "바이너리", "バイナリ", "二进制", "बाइनरी", "bin", "bin", "ثنائي", "bin", "двоич.", "ikili", "binär", "nhị phân"],
  "a11y.live.waiting": ["{pane} is waiting for input", "{pane}이(가) 입력을 기다리는 중입니다", "{pane} が入力を待っています", "{pane} 正在等待输入", "{pane} इनपुट की प्रतीक्षा कर रहा है", "{pane} está esperando una respuesta", "{pane} attend une réponse", "{pane} في انتظار الإدخال", "{pane} está aguardando resposta", "{pane}: ожидается ввод", "{pane} girdi bekliyor", "{pane} wartet auf Eingabe", "{pane} đang chờ nhập liệu"],
  "a11y.live.done": ["{pane} finished", "{pane} 작업이 끝났습니다", "{pane} が完了しました", "{pane} 已完成", "{pane} पूरा हुआ", "{pane} ha terminado", "{pane} a terminé", "{pane} انتهى", "{pane} terminou", "{pane}: готово", "{pane} tamamlandı", "{pane} ist fertig", "{pane} đã xong"],
  "a11y.live.managerReply": ["Manager replied: {text}", "매니저 응답: {text}", "マネージャーの返信: {text}", "管理器回复：{text}", "मैनेजर का उत्तर: {text}", "El Manager respondió: {text}", "Le Manager a répondu : {text}", "ردّ المدير: {text}", "O Manager respondeu: {text}", "Ответ менеджера: {text}", "Yönetici yanıtladı: {text}", "Manager antwortete: {text}", "Manager đã trả lời: {text}"],
};

export const a11yStrings: Record<string, Partial<Record<Lang, string>>> = {};
for (const [key, values] of Object.entries(rows)) {
  const entry: Partial<Record<Lang, string>> = {};
  languages.forEach((lang, index) => {
    entry[lang] = values[index];
  });
  a11yStrings[key] = entry;
}

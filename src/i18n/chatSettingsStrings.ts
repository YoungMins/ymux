// The chat view's switch, toggle and Settings section (experimental).
// Rows are [en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi].
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  "chat.showChat": [
    "Show as chat", "채팅으로 보기", "チャットで表示", "以聊天方式显示", "चैट के रूप में दिखाएँ",
    "Ver como chat", "Afficher en discussion", "عرض كمحادثة", "Mostrar como chat", "Показать как чат",
    "Sohbet olarak göster", "Als Chat anzeigen", "Hiển thị dạng trò chuyện",
  ],
  "chat.showTerminal": [
    "Show as terminal", "터미널로 보기", "ターミナルで表示", "以终端方式显示", "टर्मिनल के रूप में दिखाएँ",
    "Ver como terminal", "Afficher le terminal", "عرض كطرفية", "Mostrar como terminal", "Показать как терминал",
    "Terminal olarak göster", "Als Terminal anzeigen", "Hiển thị dạng terminal",
  ],
  "chat.fileMissing": [
    "File not found: {path}", "파일을 찾을 수 없습니다: {path}", "ファイルが見つかりません: {path}", "找不到文件：{path}",
    "फ़ाइल नहीं मिली: {path}", "Archivo no encontrado: {path}", "Fichier introuvable : {path}",
    "لم يتم العثور على الملف: {path}", "Arquivo não encontrado: {path}", "Файл не найден: {path}",
    "Dosya bulunamadı: {path}", "Datei nicht gefunden: {path}", "Không tìm thấy tệp: {path}",
  ],
  "chat.toggle": [
    "Switch between chat and terminal", "채팅과 터미널 전환", "チャットとターミナルを切り替え", "在聊天和终端之间切换",
    "चैट और टर्मिनल के बीच बदलें", "Cambiar entre chat y terminal", "Basculer entre discussion et terminal",
    "التبديل بين المحادثة والطرفية", "Alternar entre chat e terminal", "Переключить чат и терминал",
    "Sohbet ile terminal arasında geç", "Zwischen Chat und Terminal wechseln", "Chuyển giữa trò chuyện và terminal",
  ],
  "settings.section.chat": [
    "Chat view", "채팅 화면", "チャット表示", "聊天视图", "चैट दृश्य", "Vista de chat", "Vue discussion",
    "عرض المحادثة", "Visualização de chat", "Вид чата", "Sohbet görünümü", "Chat-Ansicht", "Chế độ trò chuyện",
  ],
  "settings.chat.enable": [
    "Chat view (experimental)", "채팅 화면 (실험 기능)", "チャット表示（試験的）", "聊天视图（实验性）",
    "चैट दृश्य (प्रायोगिक)", "Vista de chat (experimental)", "Vue discussion (expérimental)",
    "عرض المحادثة (تجريبي)", "Visualização de chat (experimental)", "Вид чата (экспериментальный)",
    "Sohbet görünümü (deneysel)", "Chat-Ansicht (experimentell)", "Chế độ trò chuyện (thử nghiệm)",
  ],
  "settings.chat.hint": [
    "A panel running Claude Code, Codex or Antigravity can be shown as a chat. The agent keeps running in the same terminal; only the view changes.",
    "Claude Code, Codex, Antigravity를 실행 중인 패널을 채팅으로 볼 수 있습니다. 에이전트는 같은 터미널에서 계속 실행되고 화면만 바뀝니다.",
    "Claude Code、Codex、Antigravity を実行中のパネルはチャットとして表示できます。エージェントは同じターミナルで動き続け、表示だけが変わります。",
    "运行 Claude Code、Codex 或 Antigravity 的面板可以显示为聊天。智能体仍在同一终端中运行，只有视图改变。",
    "Claude Code, Codex या Antigravity चला रहे पैनल को चैट के रूप में दिखाया जा सकता है। एजेंट उसी टर्मिनल में चलता रहता है; केवल दृश्य बदलता है।",
    "Un panel con Claude Code, Codex o Antigravity puede verse como chat. El agente sigue ejecutándose en la misma terminal; solo cambia la vista.",
    "Un panneau exécutant Claude Code, Codex ou Antigravity peut s’afficher en discussion. L’agent continue dans le même terminal ; seule la vue change.",
    "يمكن عرض لوحة تشغّل Claude Code أو Codex أو Antigravity كمحادثة. يستمر الوكيل في العمل في الطرفية نفسها، ويتغير العرض فقط.",
    "Um painel com Claude Code, Codex ou Antigravity pode ser exibido como chat. O agente continua no mesmo terminal; só a visualização muda.",
    "Панель с Claude Code, Codex или Antigravity можно показать как чат. Агент продолжает работать в том же терминале, меняется только вид.",
    "Claude Code, Codex veya Antigravity çalıştıran bir panel sohbet olarak gösterilebilir. Ajan aynı terminalde çalışmaya devam eder; yalnızca görünüm değişir.",
    "Ein Panel mit Claude Code, Codex oder Antigravity kann als Chat angezeigt werden. Der Agent läuft im selben Terminal weiter; nur die Ansicht ändert sich.",
    "Bảng đang chạy Claude Code, Codex hoặc Antigravity có thể hiển thị dạng trò chuyện. Tác nhân vẫn chạy trong cùng terminal; chỉ cách hiển thị thay đổi.",
  ],
  "settings.chat.openAs": [
    "Open as chat", "채팅으로 열기", "チャットで開く", "以聊天方式打开", "चैट के रूप में खोलें", "Abrir como chat",
    "Ouvrir en discussion", "الفتح كمحادثة", "Abrir como chat", "Открывать как чат", "Sohbet olarak aç",
    "Als Chat öffnen", "Mở dạng trò chuyện",
  ],
};

export const chatSettingsStrings: Record<string, Partial<Record<Lang, string>>> = Object.fromEntries(
  Object.entries(rows).map(([key, values]) => [
    key,
    Object.fromEntries(languages.map((l, i) => [l, values[i]])),
  ]),
);

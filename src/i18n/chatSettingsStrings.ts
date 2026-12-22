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
  "chat.start.wait": [
    "Looking for installed agents…", "설치된 에이전트를 찾는 중입니다…", "インストール済みのエージェントを検索中です…", "正在查找已安装的智能体…", "इंस्टॉल किए गए एजेंट खोजे जा रहे हैं…", "Buscando agentes instalados…", "Recherche des agents installés…", "جارٍ البحث عن الوكلاء المثبتين…", "Procurando agentes instalados…", "Поиск установленных агентов…", "Yüklü ajanlar aranıyor…", "Installierte Agenten werden gesucht…", "Đang tìm tác nhân đã cài đặt…",
  ],
  "chat.start.noAgent": [
    "No Claude Code, Codex or Antigravity agent is installed for this shell.", "이 셸에서 쓸 수 있는 Claude Code, Codex, Antigravity 에이전트가 설치되어 있지 않습니다.", "このシェルで使える Claude Code、Codex、Antigravity のエージェントがインストールされていません。", "没有为此 shell 安装 Claude Code、Codex 或 Antigravity 智能体。", "इस शेल के लिए कोई Claude Code, Codex या Antigravity एजेंट इंस्टॉल नहीं है।", "No hay ningún agente Claude Code, Codex o Antigravity instalado para este shell.", "Aucun agent Claude Code, Codex ou Antigravity n’est installé pour ce shell.", "لا يوجد وكيل Claude Code أو Codex أو Antigravity مثبت لهذه الصدفة.", "Nenhum agente Claude Code, Codex ou Antigravity está instalado para este shell.", "Для этой оболочки не установлены агенты Claude Code, Codex или Antigravity.", "Bu kabuk için Claude Code, Codex veya Antigravity ajanı yüklü değil.", "Für diese Shell ist kein Claude-Code-, Codex- oder Antigravity-Agent installiert.", "Chưa cài tác nhân Claude Code, Codex hoặc Antigravity cho shell này.",
  ],
  "chat.start.notRunning": [
    "The shell in this panel is not running.", "이 패널의 셸이 실행 중이 아닙니다.", "このパネルのシェルは実行されていません。", "此面板中的 shell 未在运行。", "इस पैनल का शेल नहीं चल रहा है।", "El shell de este panel no se está ejecutando.", "Le shell de ce panneau n’est pas en cours d’exécution.", "الصدفة في هذه اللوحة ليست قيد التشغيل.", "O shell deste painel não está em execução.", "Оболочка в этой панели не запущена.", "Bu paneldeki kabuk çalışmıyor.", "Die Shell in diesem Panel läuft nicht.", "Shell trong bảng này không chạy.",
  ],
  "chat.start.busy": [
    "The shell is busy. Wait for the running command to finish.", "셸이 사용 중입니다. 실행 중인 명령이 끝날 때까지 기다려 주세요.", "シェルは使用中です。実行中のコマンドが終わるまでお待ちください。", "shell 正忙。请等待正在运行的命令完成。", "शेल व्यस्त है। चल रही कमांड पूरी होने तक प्रतीक्षा करें।", "El shell está ocupado. Espera a que termine el comando en curso.", "Le shell est occupé. Attendez la fin de la commande en cours.", "الصدفة مشغولة. انتظر حتى ينتهي الأمر الجاري.", "O shell está ocupado. Aguarde o comando em execução terminar.", "Оболочка занята. Дождитесь завершения выполняющейся команды.", "Kabuk meşgul. Çalışan komutun bitmesini bekleyin.", "Die Shell ist beschäftigt. Warten Sie, bis der laufende Befehl beendet ist.", "Shell đang bận. Hãy đợi lệnh đang chạy hoàn tất.",
  ],
  "chat.start.noPrompt": [
    "This shell has not reported its prompt, so ymux cannot tell whether it is free. Start the agent with the + button.", "이 셸은 프롬프트를 알려 주지 않아 비어 있는지 알 수 없습니다. + 버튼으로 에이전트를 시작하세요.", "このシェルはプロンプトを通知していないため、空いているか判断できません。+ ボタンからエージェントを起動してください。", "此 shell 未报告提示符，无法判断是否空闲。请用 + 按钮启动智能体。", "इस शेल ने अपना प्रॉम्प्ट सूचित नहीं किया है, इसलिए पता नहीं चलता कि वह खाली है या नहीं। + बटन से एजेंट शुरू करें।", "Este shell no ha informado de su prompt, así que no se sabe si está libre. Inicia el agente con el botón +.", "Ce shell n’a pas signalé son invite, impossible de savoir s’il est libre. Lancez l’agent avec le bouton +.", "لم تُبلغ هذه الصدفة عن موجّهها، لذا لا يمكن معرفة ما إذا كانت متاحة. ابدأ الوكيل بزر +.", "Este shell não informou o prompt, então não dá para saber se está livre. Inicie o agente pelo botão +.", "Эта оболочка не сообщила о приглашении, поэтому неизвестно, свободна ли она. Запустите агента кнопкой +.", "Bu kabuk istemini bildirmedi, bu yüzden boş olup olmadığı anlaşılamıyor. Ajanı + düğmesiyle başlatın.", "Diese Shell hat ihren Prompt nicht gemeldet, daher ist unklar, ob sie frei ist. Starten Sie den Agenten mit der +-Schaltfläche.", "Shell này chưa báo dấu nhắc nên không biết nó có rảnh không. Hãy khởi động tác nhân bằng nút +.",
  ],
  "chat.start.notAtPrompt": [
    "The terminal is not at an empty prompt. Finish the running program or the typed line, then press Enter.", "터미널이 빈 프롬프트 상태가 아닙니다. 실행 중인 프로그램이나 입력 중인 줄을 마친 뒤 Enter를 누르세요.", "ターミナルが空のプロンプトではありません。実行中のプログラムや入力中の行を終えてから Enter を押してください。", "终端不在空白提示符处。请结束正在运行的程序或处理已输入的行，然后按 Enter。", "टर्मिनल खाली प्रॉम्प्ट पर नहीं है। चल रहा प्रोग्राम या टाइप की हुई पंक्ति पूरी करें, फिर Enter दबाएँ।", "La terminal no está en un prompt vacío. Termina el programa en curso o la línea escrita y pulsa Enter.", "Le terminal n’est pas à une invite vide. Terminez le programme en cours ou la ligne saisie, puis appuyez sur Entrée.", "الطرفية ليست عند موجّه فارغ. أنهِ البرنامج الجاري أو السطر المكتوب ثم اضغط Enter.", "O terminal não está em um prompt vazio. Conclua o programa em execução ou a linha digitada e pressione Enter.", "Терминал не на пустом приглашении. Завершите программу или набранную строку и нажмите Enter.", "Terminal boş istemde değil. Çalışan programı veya yazılan satırı bitirip Enter’a basın.", "Das Terminal steht nicht an einem leeren Prompt. Beenden Sie das laufende Programm oder die getippte Zeile und drücken Sie dann Enter.", "Terminal chưa ở dấu nhắc trống. Hãy kết thúc chương trình đang chạy hoặc dòng đang gõ rồi nhấn Enter.",
  ],
  "chat.start.otherAgent": [
    "This panel's agent cannot be shown as a chat.", "이 패널의 에이전트는 채팅으로 볼 수 없습니다.", "このパネルのエージェントはチャットで表示できません。", "此面板中的智能体无法以聊天方式显示。", "इस पैनल के एजेंट को चैट के रूप में नहीं दिखाया जा सकता।", "El agente de este panel no se puede ver como chat.", "L’agent de ce panneau ne peut pas s’afficher en discussion.", "لا يمكن عرض وكيل هذه اللوحة كمحادثة.", "O agente deste painel não pode ser exibido como chat.", "Агента этой панели нельзя показать как чат.", "Bu panelin ajanı sohbet olarak gösterilemez.", "Der Agent dieses Panels kann nicht als Chat angezeigt werden.", "Không thể hiển thị tác nhân của bảng này dạng trò chuyện.",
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
  "settings.chat.color.user": [
    "My messages", "내 메시지", "自分のメッセージ", "我的消息", "मेरे संदेश", "Mis mensajes", "Mes messages", "رسائلي", "Minhas mensagens", "Мои сообщения", "Mesajlarım", "Meine Nachrichten", "Tin nhắn của tôi",
  ],
  "settings.chat.color.agent": [
    "Agent's replies", "에이전트의 답변", "エージェントの返答", "智能体的回复", "एजेंट के जवाब", "Respuestas del agente", "Réponses de l’agent", "ردود الوكيل", "Respostas do agente", "Ответы агента", "Ajanın yanıtları", "Antworten des Agenten", "Câu trả lời của tác nhân",
  ],
  "settings.chat.color.command": [
    "Commands", "명령", "コマンド", "命令", "कमांड", "Comandos", "Commandes", "الأوامر", "Comandos", "Команды", "Komutlar", "Befehle", "Lệnh",
  ],
  "settings.chat.color.code": [
    "Code in text", "본문 속 코드", "本文中のコード", "正文中的代码", "टेक्स्ट में कोड", "Código en el texto", "Code dans le texte", "الشيفرة داخل النص", "Código no texto", "Код в тексте", "Metin içindeki kod", "Code im Text", "Mã trong văn bản",
  ],
  "settings.chat.color.resetAll": [
    "Reset all", "모두 초기화", "すべてリセット", "全部重置", "सभी रीसेट करें", "Restablecer todo", "Tout réinitialiser", "إعادة تعيين الكل", "Redefinir tudo", "Сбросить всё", "Tümünü sıfırla", "Alle zurücksetzen", "Đặt lại tất cả",
  ],
  "settings.chat.color.sampleUser": [
    "Fix the greeting", "인사말을 고쳐 주세요", "あいさつを直してください", "修改问候语", "अभिवादन ठीक करें", "Corrige el saludo", "Corrige la salutation", "أصلح التحية", "Corrija a saudação", "Исправь приветствие", "Selamlamayı düzelt", "Korrigiere die Begrüßung", "Sửa lời chào",
  ],
  "settings.chat.color.sampleReply": [
    "I updated", "수정했습니다:", "修正しました:", "已更新", "मैंने बदल दिया है:", "He actualizado", "J’ai mis à jour", "لقد حدّثت", "Atualizei", "Я обновил", "Güncelledim:", "Aktualisiert:", "Tôi đã cập nhật",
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

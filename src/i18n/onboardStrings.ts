// First-run card and empty-canvas strings (all 13 languages). Glossary: a canvas
// item is a "panel", a project space is a "workspace", the AI CLI is an "agent".
// Row order: en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi.
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  "onboard.title": ["Getting started", "시작하기", "はじめに", "快速入门", "शुरू करें", "Primeros pasos", "Pour commencer", "البدء", "Primeiros passos", "Начало работы", "Başlarken", "Erste Schritte", "Bắt đầu"],
  "onboard.intro": [
    "Three optional steps. Nothing starts or changes until you click.",
    "선택 사항인 세 단계입니다. 클릭하기 전에는 아무것도 시작되거나 바뀌지 않습니다.",
    "任意の3ステップです。クリックするまで何も起動せず、何も変わりません。",
    "三个可选步骤。在你点击之前，不会启动或更改任何内容。",
    "तीन वैकल्पिक चरण। जब तक आप क्लिक नहीं करते, कुछ भी शुरू या नहीं बदलता।",
    "Tres pasos opcionales. No se inicia ni cambia nada hasta que hagas clic.",
    "Trois étapes facultatives. Rien ne démarre ni ne change tant que vous ne cliquez pas.",
    "ثلاث خطوات اختيارية. لن يبدأ شيء ولن يتغير شيء حتى تنقر.",
    "Três passos opcionais. Nada inicia nem muda até você clicar.",
    "Три необязательных шага. Ничего не запускается и не меняется, пока вы не нажмёте.",
    "Üç isteğe bağlı adım. Siz tıklayana kadar hiçbir şey başlamaz veya değişmez.",
    "Drei optionale Schritte. Nichts startet oder ändert sich, bevor Sie klicken.",
    "Ba bước tùy chọn. Không có gì được bắt đầu hay thay đổi cho đến khi bạn nhấp.",
  ],
  "onboard.agent": ["Start an agent", "에이전트 시작", "エージェントを起動", "启动智能体", "एजेंट शुरू करें", "Iniciar un agente", "Démarrer un agent", "تشغيل وكيل", "Iniciar um agente", "Запустить агента", "Bir ajan başlat", "Agent starten", "Khởi động một agent"],
  "onboard.agentHint": [
    "Runs an installed agent in a new panel. If none is installed, open a plain terminal instead.",
    "설치된 에이전트를 새 패널에서 실행합니다. 설치된 것이 없으면 일반 터미널을 여세요.",
    "インストール済みのエージェントを新しいパネルで実行します。ない場合は、通常のターミナルを開いてください。",
    "在新面板中运行已安装的智能体。若未安装任何智能体，请改为打开普通终端。",
    "इंस्टॉल किए गए एजेंट को नए पैनल में चलाता है। कोई इंस्टॉल न हो तो इसके बजाय सामान्य टर्मिनल खोलें।",
    "Ejecuta un agente instalado en un panel nuevo. Si no hay ninguno instalado, abre un terminal normal.",
    "Lance un agent installé dans un nouveau panneau. Si aucun n’est installé, ouvrez un terminal ordinaire.",
    "يشغّل وكيلًا مثبّتًا في لوحة جديدة. إذا لم يكن أي وكيل مثبّتًا، فافتح طرفية عادية بدلًا من ذلك.",
    "Executa um agente instalado em um novo painel. Se nenhum estiver instalado, abra um terminal comum.",
    "Запускает установленного агента в новой панели. Если ни одного нет, откройте обычный терминал.",
    "Yüklü bir ajanı yeni bir panelde çalıştırır. Hiçbiri yüklü değilse bunun yerine normal bir terminal açın.",
    "Startet einen installierten Agenten in einem neuen Panel. Ist keiner installiert, öffnen Sie stattdessen ein normales Terminal.",
    "Chạy một agent đã cài trong một bảng mới. Nếu chưa cài agent nào, hãy mở một terminal thông thường.",
  ],
  "onboard.startAgent": ["Start {name}", "{name} 시작", "{name} を起動", "启动 {name}", "{name} शुरू करें", "Iniciar {name}", "Démarrer {name}", "تشغيل {name}", "Iniciar {name}", "Запустить {name}", "{name} başlat", "{name} starten", "Khởi động {name}"],
  "onboard.openTerminal": ["Open a terminal", "터미널 열기", "ターミナルを開く", "打开终端", "टर्मिनल खोलें", "Abrir un terminal", "Ouvrir un terminal", "فتح طرفية", "Abrir um terminal", "Открыть терминал", "Terminal aç", "Terminal öffnen", "Mở một terminal"],
  "onboard.tracking": ["Turn on agent tracking (optional)", "에이전트 추적 켜기 (선택)", "エージェント追跡をオンにする (任意)", "开启智能体跟踪（可选）", "एजेंट ट्रैकिंग चालू करें (वैकल्पिक)", "Activar el seguimiento de agentes (opcional)", "Activer le suivi des agents (facultatif)", "تشغيل تتبع الوكلاء (اختياري)", "Ativar o rastreamento de agentes (opcional)", "Включить отслеживание агентов (по желанию)", "Ajan izlemeyi aç (isteğe bağlı)", "Agent-Verfolgung einschalten (optional)", "Bật theo dõi agent (tùy chọn)"],
  "onboard.trackingHint": [
    "Adds ymux's hooks to Claude Code's settings.json so ymux can show what each agent is doing. You can turn it off again in Settings.",
    "각 에이전트가 하는 일을 ymux가 보여줄 수 있도록 Claude Code의 settings.json에 ymux 훅을 추가합니다. 설정에서 다시 끌 수 있습니다.",
    "各エージェントの動きを ymux が表示できるよう、Claude Code の settings.json に ymux のフックを追加します。設定でいつでもオフにできます。",
    "向 Claude Code 的 settings.json 添加 ymux 钩子，使 ymux 能显示每个智能体在做什么。可随时在设置中关闭。",
    "हर एजेंट क्या कर रहा है यह ymux दिखा सके, इसके लिए Claude Code की settings.json में ymux के हुक जोड़ता है। आप इसे सेटिंग्स में फिर बंद कर सकते हैं।",
    "Añade los hooks de ymux al settings.json de Claude Code para que ymux muestre qué hace cada agente. Puedes desactivarlo de nuevo en Configuración.",
    "Ajoute les hooks de ymux au settings.json de Claude Code pour que ymux montre ce que fait chaque agent. Vous pouvez le désactiver à nouveau dans les Paramètres.",
    "يضيف خطافات ymux إلى ملف settings.json الخاص بـ Claude Code ليتمكن ymux من عرض ما يفعله كل وكيل. يمكنك إيقافه مجددًا من الإعدادات.",
    "Adiciona os hooks do ymux ao settings.json do Claude Code para que o ymux mostre o que cada agente está fazendo. Você pode desativar de novo em Configurações.",
    "Добавляет хуки ymux в settings.json Claude Code, чтобы ymux показывал, что делает каждый агент. Позже это можно отключить в настройках.",
    "Her ajanın ne yaptığını gösterebilmesi için Claude Code'un settings.json dosyasına ymux kancalarını ekler. Ayarlardan yeniden kapatabilirsiniz.",
    "Fügt die Hooks von ymux zur settings.json von Claude Code hinzu, damit ymux anzeigen kann, was jeder Agent tut. In den Einstellungen lässt es sich wieder ausschalten.",
    "Thêm hook của ymux vào settings.json của Claude Code để ymux hiển thị từng agent đang làm gì. Bạn có thể tắt lại trong Cài đặt.",
  ],
  "onboard.turnOn": ["Turn on tracking", "추적 켜기", "追跡をオンにする", "开启跟踪", "ट्रैकिंग चालू करें", "Activar seguimiento", "Activer le suivi", "تشغيل التتبع", "Ativar rastreamento", "Включить отслеживание", "İzlemeyi aç", "Verfolgung einschalten", "Bật theo dõi"],
  "onboard.link": ["Link two panels", "패널 두 개 연결", "2つのパネルをリンク", "链接两个面板", "दो पैनल लिंक करें", "Enlazar dos paneles", "Lier deux panneaux", "ربط لوحتين", "Vincular dois painéis", "Связать две панели", "İki paneli bağla", "Zwei Panels verknüpfen", "Liên kết hai bảng"],
  "onboard.linkHint": [
    "Drag from a handle on one panel's edge to another agent's panel, or use {linkTo} in a panel's menu.",
    "한 패널 가장자리의 핸들에서 다른 에이전트의 패널로 드래그하거나, 패널 메뉴의 \"{linkTo}\"를 사용하세요.",
    "パネルの端にあるハンドルから別のエージェントのパネルへドラッグするか、パネルのメニューの「{linkTo}」を使います。",
    "从一个面板边缘的手柄拖到另一个智能体的面板，或使用面板菜单中的“{linkTo}”。",
    "एक पैनल के किनारे के हैंडल से दूसरे एजेंट के पैनल तक खींचें, या पैनल के मेनू में \"{linkTo}\" का उपयोग करें।",
    "Arrastra desde un tirador en el borde de un panel hasta el panel de otro agente, o usa «{linkTo}» en el menú del panel.",
    "Faites glisser une poignée du bord d’un panneau vers le panneau d’un autre agent, ou utilisez « {linkTo} » dans le menu du panneau.",
    "اسحب من مقبض على حافة لوحة إلى لوحة وكيل آخر، أو استخدم «{linkTo}» من قائمة اللوحة.",
    "Arraste de uma alça na borda de um painel até o painel de outro agente, ou use “{linkTo}” no menu do painel.",
    "Перетащите маркер на краю одной панели на панель другого агента или выберите «{linkTo}» в меню панели.",
    "Bir panelin kenarındaki tutamaçtan başka bir ajanın paneline sürükleyin veya panel menüsündeki “{linkTo}” seçeneğini kullanın.",
    "Ziehen Sie einen Griff am Rand eines Panels auf das Panel eines anderen Agenten oder nutzen Sie „{linkTo}“ im Panel-Menü.",
    "Kéo từ một tay nắm ở cạnh một bảng sang bảng của agent khác, hoặc dùng \"{linkTo}\" trong menu của bảng.",
  ],
  "onboard.done": ["Done", "완료", "完了", "已完成", "पूर्ण", "Hecho", "Fait", "تم", "Concluído", "Готово", "Tamam", "Erledigt", "Xong"],
  "onboard.todo": ["Not done yet", "아직 안 함", "未完了", "尚未完成", "अभी पूरा नहीं", "Pendiente", "À faire", "لم يتم بعد", "Pendente", "Не выполнено", "Henüz yapılmadı", "Noch offen", "Chưa xong"],
  "onboard.dismiss": ["Dismiss", "닫기", "閉じる", "关闭", "बंद करें", "Descartar", "Ignorer", "تجاهل", "Dispensar", "Скрыть", "Kapat", "Ausblenden", "Ẩn"],
  "onboard.show": ["Show getting started", "시작 안내 다시 보기", "はじめにを表示", "显示快速入门", "शुरू करें दिखाएँ", "Mostrar primeros pasos", "Afficher « Pour commencer »", "عرض البدء", "Mostrar primeiros passos", "Показать «Начало работы»", "Başlarken'i göster", "Erste Schritte anzeigen", "Hiện phần Bắt đầu"],
  "onboard.empty.title": ["No panels here yet", "아직 패널이 없습니다", "まだパネルがありません", "这里还没有面板", "यहाँ अभी कोई पैनल नहीं है", "Aún no hay paneles", "Aucun panneau pour l’instant", "لا توجد لوحات هنا بعد", "Ainda não há painéis aqui", "Здесь пока нет панелей", "Burada henüz panel yok", "Hier gibt es noch keine Panels", "Chưa có bảng nào ở đây"],
  "onboard.empty.hint": [
    "Right-click the canvas to add a panel, or press {key} to open the command palette.",
    "캔버스에서 오른쪽 버튼을 눌러 패널을 추가하거나, {key}로 명령 팔레트를 여세요.",
    "キャンバスを右クリックしてパネルを追加するか、{key} でコマンドパレットを開きます。",
    "右键单击画布可添加面板，或按 {key} 打开命令面板。",
    "पैनल जोड़ने के लिए कैनवास पर राइट-क्लिक करें, या कमांड पैलेट खोलने के लिए {key} दबाएँ।",
    "Haz clic derecho en el lienzo para añadir un panel, o pulsa {key} para abrir la paleta de comandos.",
    "Faites un clic droit sur le canevas pour ajouter un panneau, ou appuyez sur {key} pour ouvrir la palette de commandes.",
    "انقر بزر الفأرة الأيمن على اللوحة القماشية لإضافة لوحة، أو اضغط {key} لفتح لوحة الأوامر.",
    "Clique com o botão direito na tela para adicionar um painel, ou pressione {key} para abrir a paleta de comandos.",
    "Щёлкните правой кнопкой по холсту, чтобы добавить панель, или нажмите {key}, чтобы открыть палитру команд.",
    "Panel eklemek için tuvale sağ tıklayın veya komut paletini açmak için {key} tuşlarına basın.",
    "Klicken Sie mit der rechten Maustaste auf die Arbeitsfläche, um ein Panel hinzuzufügen, oder drücken Sie {key}, um die Befehlspalette zu öffnen.",
    "Nhấp chuột phải vào canvas để thêm một bảng, hoặc nhấn {key} để mở bảng lệnh.",
  ],
  "onboard.empty.more": ["More…", "더 보기…", "その他…", "更多…", "और…", "Más…", "Plus…", "المزيد…", "Mais…", "Ещё…", "Daha fazla…", "Mehr…", "Thêm…"],
};

export const onboardStrings: Record<string, Partial<Record<Lang, string>>> = {};
for (const [key, values] of Object.entries(rows)) {
  const entry: Partial<Record<Lang, string>> = {};
  languages.forEach((lang, index) => {
    entry[lang] = values[index];
  });
  onboardStrings[key] = entry;
}

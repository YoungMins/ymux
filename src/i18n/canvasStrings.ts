// Canvas colour settings and memo panels (all 13 languages).
// Row order: en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi.
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  "settings.section.canvas": ["Canvas", "캔버스", "キャンバス", "画布", "कैनवास", "Lienzo", "Canevas", "اللوحة", "Tela", "Холст", "Tuval", "Canvas", "Canvas"],
  "settings.canvas.heading": ["Canvas", "캔버스", "キャンバス", "画布", "कैनवास", "Lienzo", "Canevas", "اللوحة", "Tela", "Холст", "Tuval", "Canvas", "Canvas"],
  "settings.canvas.bg": ["Background colour", "배경 색상", "背景色", "背景颜色", "पृष्ठभूमि रंग", "Color de fondo", "Couleur de fond", "لون الخلفية", "Cor de fundo", "Цвет фона", "Arka plan rengi", "Hintergrundfarbe", "Màu nền"],
  "settings.canvas.auto": ["Auto (from the theme)", "자동 (테마 기준)", "自動(テーマから)", "自动（跟随主题）", "स्वचालित (थीम से)", "Automático (según el tema)", "Auto (selon le thème)", "تلقائي (من السمة)", "Automático (do tema)", "Авто (по теме)", "Otomatik (temadan)", "Automatisch (vom Theme)", "Tự động (theo giao diện)"],
  "settings.canvas.reset": ["Reset to auto", "자동으로 되돌리기", "自動に戻す", "恢复为自动", "स्वचालित पर रीसेट करें", "Restablecer a automático", "Revenir à auto", "إعادة إلى تلقائي", "Voltar ao automático", "Сбросить на авто", "Otomatiğe sıfırla", "Auf Automatik zurücksetzen", "Đặt lại về tự động"],
  "settings.canvas.grid": ["Dot grid", "점 격자", "ドットグリッド", "点阵网格", "बिंदु ग्रिड", "Cuadrícula de puntos", "Grille de points", "شبكة النقاط", "Grade de pontos", "Сетка из точек", "Nokta ızgarası", "Punktraster", "Lưới chấm"],
  "settings.canvas.gridColor": ["Dot colour", "점 색상", "ドットの色", "点的颜色", "बिंदु का रंग", "Color de los puntos", "Couleur des points", "لون النقاط", "Cor dos pontos", "Цвет точек", "Nokta rengi", "Punktfarbe", "Màu chấm"],
  "settings.canvas.shadow": ["Panel shadow", "패널 그림자", "パネルの影", "面板阴影", "पैनल की छाया", "Sombra de los paneles", "Ombre des panneaux", "ظل اللوحات", "Sombra dos painéis", "Тень панелей", "Panel gölgesi", "Panelschatten", "Bóng đổ của bảng"],
  "canvas.splitToggle": ["Toggle split layout", "분할 레이아웃 전환", "分割レイアウトの切り替え", "切换分屏布局", "स्प्लिट लेआउट बदलें", "Alternar diseño dividido", "Basculer la disposition divisée", "تبديل التخطيط المقسّم", "Alternar layout dividido", "Переключить раскладку с разделением", "Bölünmüş düzeni aç/kapat", "Geteiltes Layout umschalten", "Bật/tắt bố cục chia ô"],
  "settings.canvas.layoutMode": ["Default layout", "기본 레이아웃", "既定のレイアウト", "默认布局", "डिफ़ॉल्ट लेआउट", "Diseño predeterminado", "Disposition par défaut", "التخطيط الافتراضي", "Layout padrão", "Раскладка по умолчанию", "Varsayılan düzen", "Standardlayout", "Bố cục mặc định"],
  "settings.canvas.layoutCanvas": ["Free canvas", "자유 캔버스", "フリーキャンバス", "自由画布", "मुक्त कैनवास", "Lienzo libre", "Canevas libre", "لوحة حرة", "Tela livre", "Свободный холст", "Serbest tuval", "Freie Canvas", "Canvas tự do"],
  "settings.canvas.layoutSplit": ["Split (tiled)", "분할(타일)", "分割(タイル)", "分屏（平铺）", "स्प्लिट (टाइल)", "Dividido (en mosaico)", "Divisé (en mosaïque)", "مقسّم (متجاور)", "Dividido (lado a lado)", "Разделённая (плитки)", "Bölünmüş (döşeme)", "Geteilt (gekachelt)", "Chia ô (xếp ngói)"],
  "memo.title": ["Memo", "메모", "メモ", "便签", "मेमो", "Nota", "Mémo", "مذكرة", "Memorando", "Заметка", "Not", "Memo", "Ghi chú"],
  "memo.new": ["New memo", "새 메모", "新しいメモ", "新建便签", "नया मेमो", "Nueva nota", "Nouveau mémo", "مذكرة جديدة", "Novo memorando", "Новая заметка", "Yeni not", "Neues Memo", "Ghi chú mới"],
  "memo.add": ["+ Memo", "+ 메모", "+ メモ", "+ 便签", "+ मेमो", "+ Nota", "+ Mémo", "+ مذكرة", "+ Memorando", "+ Заметка", "+ Not", "+ Memo", "+ Ghi chú"],
  "memo.newHere": ["New memo here", "여기에 새 메모", "ここに新しいメモ", "在此新建便签", "यहाँ नया मेमो", "Nueva nota aquí", "Nouveau mémo ici", "مذكرة جديدة هنا", "Novo memorando aqui", "Новая заметка здесь", "Buraya yeni not", "Neues Memo hier", "Ghi chú mới tại đây"],
  "memo.placeholder": ["Write a note…", "메모를 작성하세요…", "メモを書いてください…", "写点什么…", "कुछ लिखें…", "Escribe una nota…", "Écrivez une note…", "اكتب ملاحظة…", "Escreva uma nota…", "Напишите заметку…", "Bir not yazın…", "Notiz schreiben…", "Viết ghi chú…"],
  "memo.color": ["Colour", "색상", "色", "颜色", "रंग", "Color", "Couleur", "اللون", "Cor", "Цвет", "Renk", "Farbe", "Màu"],
  "memo.color.yellow": ["Yellow", "노랑", "黄", "黄色", "पीला", "Amarillo", "Jaune", "أصفر", "Amarelo", "Жёлтый", "Sarı", "Gelb", "Vàng"],
  "memo.color.orange": ["Orange", "주황", "オレンジ", "橙色", "नारंगी", "Naranja", "Orange", "برتقالي", "Laranja", "Оранжевый", "Turuncu", "Orange", "Cam"],
  "memo.color.green": ["Green", "초록", "緑", "绿色", "हरा", "Verde", "Vert", "أخضر", "Verde", "Зелёный", "Yeşil", "Grün", "Xanh lá"],
  "memo.color.blue": ["Blue", "파랑", "青", "蓝色", "नीला", "Azul", "Bleu", "أزرق", "Azul", "Синий", "Mavi", "Blau", "Xanh dương"],
  "memo.color.purple": ["Purple", "보라", "紫", "紫色", "बैंगनी", "Morado", "Violet", "بنفسجي", "Roxo", "Фиолетовый", "Mor", "Lila", "Tím"],
  "memo.color.pink": ["Pink", "분홍", "ピンク", "粉色", "गुलाबी", "Rosa", "Rose", "وردي", "Rosa", "Розовый", "Pembe", "Rosa", "Hồng"],
  "memo.color.grey": ["Grey", "회색", "グレー", "灰色", "धूसर", "Gris", "Gris", "رمادي", "Cinza", "Серый", "Gri", "Grau", "Xám"],
  "memo.shortcut": ["Add a new memo to the canvas", "캔버스에 새 메모 추가", "キャンバスに新しいメモを追加", "在画布上添加新便签", "कैनवास पर नया मेमो जोड़ें", "Añadir una nota nueva al lienzo", "Ajouter un nouveau mémo au canevas", "إضافة مذكرة جديدة إلى اللوحة", "Adicionar um novo memorando à tela", "Добавить новую заметку на холст", "Tuvale yeni bir not ekle", "Neues Memo auf der Canvas hinzufügen", "Thêm ghi chú mới vào canvas"],
  "memo.buttonTitle": ["Add a memo", "메모 추가", "メモを追加", "添加便签", "मेमो जोड़ें", "Añadir una nota", "Ajouter un mémo", "إضافة مذكرة", "Adicionar um memorando", "Добавить заметку", "Not ekle", "Memo hinzufügen", "Thêm ghi chú"],
};

export const canvasStrings: Record<string, Partial<Record<Lang, string>>> = {};
for (const [key, values] of Object.entries(rows)) {
  const entry: Partial<Record<Lang, string>> = {};
  languages.forEach((lang, index) => {
    entry[lang] = values[index];
  });
  canvasStrings[key] = entry;
}

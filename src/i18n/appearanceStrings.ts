// Settings -> General -> Appearance (dark / light / match system).
// Rows are [en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi].
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  label: [
    "Appearance",
    "화면 모드",
    "外観",
    "外观",
    "रूप-रंग",
    "Apariencia",
    "Apparence",
    "المظهر",
    "Aparência",
    "Оформление",
    "Görünüm",
    "Erscheinungsbild",
    "Giao diện",
  ],
  dark: [
    "Dark",
    "어둡게",
    "ダーク",
    "深色",
    "डार्क",
    "Oscuro",
    "Sombre",
    "داكن",
    "Escuro",
    "Тёмное",
    "Koyu",
    "Dunkel",
    "Tối",
  ],
  light: [
    "Light",
    "밝게",
    "ライト",
    "浅色",
    "लाइट",
    "Claro",
    "Clair",
    "فاتح",
    "Claro",
    "Светлое",
    "Açık",
    "Hell",
    "Sáng",
  ],
  system: [
    "Match system",
    "시스템 설정 따르기",
    "システムに合わせる",
    "跟随系统",
    "सिस्टम के अनुसार",
    "Igual que el sistema",
    "Comme le système",
    "مطابقة النظام",
    "Seguir o sistema",
    "Как в системе",
    "Sistemle aynı",
    "Wie das System",
    "Theo hệ thống",
  ],
  hint: [
    "Terminals with a custom background keep their colours.",
    "배경색을 직접 지정한 터미널은 그 색을 유지합니다.",
    "背景色を指定したターミナルはその色のままです。",
    "已自定义背景色的终端保持其颜色。",
    "कस्टम पृष्ठभूमि वाले टर्मिनल अपने रंग बनाए रखते हैं।",
    "Los terminales con un fondo personalizado conservan sus colores.",
    "Les terminaux au fond personnalisé gardent leurs couleurs.",
    "تحتفظ الطرفيات ذات الخلفية المخصصة بألوانها.",
    "Terminais com fundo personalizado mantêm as suas cores.",
    "Терминалы с собственным фоном сохраняют свои цвета.",
    "Arka planı özelleştirilmiş terminaller renklerini korur.",
    "Terminals mit eigenem Hintergrund behalten ihre Farben.",
    "Terminal có nền tùy chỉnh giữ nguyên màu của chúng.",
  ],
};

export const appearanceStrings: Record<string, Partial<Record<Lang, string>>> = {};
for (const [key, values] of Object.entries(rows)) {
  const entry: Partial<Record<Lang, string>> = {};
  languages.forEach((lang, index) => {
    entry[lang] = values[index];
  });
  appearanceStrings[`settings.appearance.${key}`] = entry;
}

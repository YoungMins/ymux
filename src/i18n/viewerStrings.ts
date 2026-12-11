// Image panel and HTML preview (all 13 languages).
// Row order: en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi.
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  "image.title": ["Image", "이미지", "画像", "图片", "छवि", "Imagen", "Image", "صورة", "Imagem", "Изображение", "Görüntü", "Bild", "Hình ảnh"],
  "image.fit": ["Fit to panel", "패널에 맞춤", "パネルに合わせる", "适应面板", "पैनल में फ़िट करें", "Ajustar al panel", "Ajuster au panneau", "ملاءمة اللوحة", "Ajustar ao painel", "Вписать в панель", "Panele sığdır", "An Panel anpassen", "Vừa khung"],
  "image.actual": ["Actual size (100%)", "실제 크기 (100%)", "実際のサイズ (100%)", "实际大小 (100%)", "वास्तविक आकार (100%)", "Tamaño real (100%)", "Taille réelle (100 %)", "الحجم الفعلي (100%)", "Tamanho real (100%)", "Реальный размер (100%)", "Gerçek boyut (%100)", "Originalgröße (100 %)", "Kích thước thật (100%)"],
  "image.reload": ["Reload image", "이미지 다시 읽기", "画像を再読み込み", "重新加载图片", "छवि फिर से लोड करें", "Recargar imagen", "Recharger l'image", "إعادة تحميل الصورة", "Recarregar imagem", "Перезагрузить изображение", "Görüntüyü yeniden yükle", "Bild neu laden", "Tải lại hình ảnh"],
  "image.failed": ["Could not show this image:", "이미지를 표시할 수 없습니다:", "この画像を表示できません:", "无法显示此图片：", "यह छवि नहीं दिखाई जा सकी:", "No se pudo mostrar esta imagen:", "Impossible d'afficher cette image :", "تعذّر عرض هذه الصورة:", "Não foi possível mostrar esta imagem:", "Не удалось показать изображение:", "Bu görüntü gösterilemedi:", "Das Bild kann nicht angezeigt werden:", "Không thể hiển thị hình ảnh này:"],
  "image.empty": ["No image", "이미지 없음", "画像なし", "没有图片", "कोई छवि नहीं", "Sin imagen", "Aucune image", "لا توجد صورة", "Sem imagem", "Нет изображения", "Görüntü yok", "Kein Bild", "Không có hình ảnh"],
  "fsError.too_broad": [
    "This folder is too broad to preview: put the page in its own folder (not a drive root or your home folder).",
    "이 폴더는 미리보기에 너무 넓습니다. 페이지를 전용 폴더에 넣어 주세요(드라이브 루트나 홈 폴더는 안 됩니다).",
    "このフォルダーは広すぎてプレビューできません。ページ専用のフォルダーに入れてください(ドライブのルートやホームフォルダーは不可)。",
    "此文件夹范围过大，无法预览：请将页面放入单独的文件夹（不能是驱动器根目录或主目录）。",
    "यह फ़ोल्डर पूर्वावलोकन के लिए बहुत बड़ा है: पेज को अपने अलग फ़ोल्डर में रखें (ड्राइव रूट या होम फ़ोल्डर नहीं)।",
    "Esta carpeta es demasiado amplia para la vista previa: pon la página en su propia carpeta (no la raíz de una unidad ni tu carpeta personal).",
    "Ce dossier est trop large pour l'aperçu : placez la page dans son propre dossier (ni la racine d'un lecteur ni votre dossier personnel).",
    "هذا المجلد واسع جدًا للمعاينة: ضع الصفحة في مجلد خاص بها (وليس جذر قرص أو مجلدك الشخصي).",
    "Esta pasta é ampla demais para a pré-visualização: coloque a página em uma pasta própria (não a raiz da unidade nem a pasta pessoal).",
    "Эта папка слишком широкая для предпросмотра: поместите страницу в отдельную папку (не корень диска и не домашнюю папку).",
    "Bu klasör önizleme için fazla geniş: sayfayı kendi klasörüne koyun (sürücü kökü veya ana klasör olmaz).",
    "Dieser Ordner ist für die Vorschau zu breit: Legen Sie die Seite in einen eigenen Ordner (nicht Laufwerkswurzel oder Home-Ordner).",
    "Thư mục này quá rộng để xem trước: hãy đặt trang vào thư mục riêng (không phải gốc ổ đĩa hay thư mục chính).",
  ],
  "image.unsupported": [
    "This file is too large, or not a picture ymux can show. Opened in your default app.",
    "이 파일은 너무 크거나 ymux가 표시할 수 없는 이미지입니다. 기본 앱으로 열었습니다.",
    "このファイルは大きすぎるか、ymux で表示できない画像です。既定のアプリで開きました。",
    "此文件过大，或不是 ymux 能显示的图片。已用默认应用打开。",
    "यह फ़ाइल बहुत बड़ी है, या ymux इसे छवि के रूप में नहीं दिखा सकता। इसे डिफ़ॉल्ट ऐप में खोला गया।",
    "Este archivo es demasiado grande o no es una imagen que ymux pueda mostrar. Se abrió en tu app predeterminada.",
    "Ce fichier est trop volumineux ou n'est pas une image que ymux peut afficher. Ouvert dans votre application par défaut.",
    "هذا الملف كبير جدًا أو ليس صورة يمكن لـ ymux عرضها. تم فتحه في التطبيق الافتراضي.",
    "Este arquivo é grande demais ou não é uma imagem que o ymux consiga mostrar. Aberto no app padrão.",
    "Файл слишком большой или не является изображением, которое ymux может показать. Открыт в приложении по умолчанию.",
    "Bu dosya çok büyük ya da ymux'un gösterebileceği bir görüntü değil. Varsayılan uygulamada açıldı.",
    "Diese Datei ist zu groß oder kein Bild, das ymux anzeigen kann. In der Standard-App geöffnet.",
    "Tệp này quá lớn hoặc không phải hình ảnh ymux có thể hiển thị. Đã mở bằng ứng dụng mặc định.",
  ],
  "fsError.not_image": ["Not a picture ymux can show.", "ymux가 표시할 수 있는 이미지가 아닙니다.", "ymux で表示できる画像ではありません。", "不是 ymux 能显示的图片。", "ymux द्वारा दिखाई जा सकने वाली छवि नहीं है।", "No es una imagen que ymux pueda mostrar.", "Ce n'est pas une image que ymux peut afficher.", "ليست صورة يمكن لـ ymux عرضها.", "Não é uma imagem que o ymux consiga mostrar.", "Это не изображение, которое ymux может показать.", "ymux'un gösterebileceği bir görüntü değil.", "Kein Bild, das ymux anzeigen kann.", "Không phải hình ảnh ymux có thể hiển thị."],
  "preview.unavailable": ["Preview unavailable: {reason}", "미리보기를 사용할 수 없습니다: {reason}", "プレビューを利用できません: {reason}", "无法预览：{reason}", "पूर्वावलोकन उपलब्ध नहीं: {reason}", "Vista previa no disponible: {reason}", "Aperçu indisponible : {reason}", "المعاينة غير متاحة: {reason}", "Pré-visualização indisponível: {reason}", "Предпросмотр недоступен: {reason}", "Önizleme kullanılamıyor: {reason}", "Vorschau nicht verfügbar: {reason}", "Không thể xem trước: {reason}"],
};

export const viewerStrings: Record<string, Partial<Record<Lang, string>>> = {};
for (const [key, values] of Object.entries(rows)) {
  const entry: Partial<Record<Lang, string>> = {};
  languages.forEach((lang, index) => {
    entry[lang] = values[index];
  });
  viewerStrings[key] = entry;
}

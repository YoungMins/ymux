// Strings of the chat view's prompt bar (all 13 languages).
// Row order: en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi.
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  "chat.nav.prev": ["Previous message of mine", "내 이전 메시지", "前の自分のメッセージ", "我的上一条消息", "मेरा पिछला संदेश", "Mi mensaje anterior", "Mon message précédent", "رسالتي السابقة", "Minha mensagem anterior", "Моё предыдущее сообщение", "Önceki mesajım", "Meine vorige Nachricht", "Tin nhắn trước của tôi"],
  "chat.nav.next": ["Next message of mine", "내 다음 메시지", "次の自分のメッセージ", "我的下一条消息", "मेरा अगला संदेश", "Mi mensaje siguiente", "Mon message suivant", "رسالتي التالية", "Minha próxima mensagem", "Моё следующее сообщение", "Sonraki mesajım", "Meine nächste Nachricht", "Tin nhắn sau của tôi"],
  "chat.nav.list": ["My messages", "내 메시지 목록", "自分のメッセージ一覧", "我的消息列表", "मेरे संदेश", "Mis mensajes", "Mes messages", "رسائلي", "Minhas mensagens", "Мои сообщения", "Mesajlarım", "Meine Nachrichten", "Tin nhắn của tôi"],
  "chat.nav.goto": ["Go to this message", "이 메시지로 이동", "このメッセージへ移動", "跳到这条消息", "इस संदेश पर जाएँ", "Ir a este mensaje", "Aller à ce message", "الانتقال إلى هذه الرسالة", "Ir para esta mensagem", "Перейти к этому сообщению", "Bu mesaja git", "Zu dieser Nachricht", "Đến tin nhắn này"],
  "chat.nav.looking": ["Looking for your message…", "내 메시지를 찾는 중…", "自分のメッセージを探しています…", "正在查找你的消息…", "आपका संदेश खोजा जा रहा है…", "Buscando su mensaje…", "Recherche de votre message…", "جارٍ البحث عن رسالتك…", "Procurando sua mensagem…", "Поиск вашего сообщения…", "Mesajınız aranıyor…", "Ihre Nachricht wird gesucht…", "Đang tìm tin nhắn của bạn…"],
  "chat.nav.tooFar": ["Your message is too far back to load here", "내 메시지가 너무 오래되어 여기에 불러올 수 없습니다", "メッセージが古すぎてここには読み込めません", "你的消息太早，无法在此加载", "आपका संदेश बहुत पुराना है, यहाँ लोड नहीं हो सकता", "Su mensaje está demasiado atrás para cargarlo aquí", "Votre message est trop ancien pour être chargé ici", "رسالتك أقدم من أن تُحمَّل هنا", "Sua mensagem está muito atrás para carregar aqui", "Ваше сообщение слишком далеко, чтобы загрузить его здесь", "Mesajınız buraya yüklenemeyecek kadar geride", "Ihre Nachricht liegt zu weit zurück, um sie hier zu laden", "Tin nhắn của bạn quá cũ, không tải được ở đây"],
  "chat.nav.loadOlder": ["Load older", "이전 것 불러오기", "さらに古いものを読み込む", "加载更早的", "पुराने लोड करें", "Cargar anteriores", "Charger plus ancien", "تحميل الأقدم", "Carregar anteriores", "Загрузить более ранние", "Daha eskileri yükle", "Ältere laden", "Tải cũ hơn"],
  "chat.nav.picture": ["(attachment)", "(첨부 파일)", "（添付ファイル）", "（附件）", "(अनुलग्नक)", "(adjunto)", "(pièce jointe)", "(مرفق)", "(anexo)", "(вложение)", "(ek)", "(Anhang)", "(tệp đính kèm)"],
};

export const chatNavStrings: Record<string, Partial<Record<Lang, string>>> = {};
for (const [key, values] of Object.entries(rows)) {
  const entry: Partial<Record<Lang, string>> = {};
  languages.forEach((lang, index) => {
    entry[lang] = values[index];
  });
  chatNavStrings[key] = entry;
}

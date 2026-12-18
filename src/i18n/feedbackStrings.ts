// Feedback banner strings (all 13 languages). We only open a page: no text
// claims a review or a star was given.
// Row order: en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi.
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  "feedback.textStore": [
    "If yMux is useful to you, you can rate it in the Microsoft Store or star it on GitHub.",
    "yMux가 도움이 되었다면 Microsoft Store에서 평가하거나 GitHub에서 Star를 눌러 주실 수 있습니다.",
    "yMux がお役に立てていれば、Microsoft Store で評価するか、GitHub でスターを付けることができます。",
    "如果 yMux 对您有帮助，可以在 Microsoft Store 中评分，或在 GitHub 上点星标。",
    "यदि yMux आपके काम आता है, तो आप इसे Microsoft Store में रेट कर सकते हैं या GitHub पर स्टार दे सकते हैं।",
    "Si yMux te resulta útil, puedes valorarlo en Microsoft Store o darle una estrella en GitHub.",
    "Si yMux vous est utile, vous pouvez le noter dans le Microsoft Store ou lui mettre une étoile sur GitHub.",
    "إذا كان yMux مفيدًا لك، يمكنك تقييمه في Microsoft Store أو منحه نجمة على GitHub.",
    "Se o yMux for útil para você, pode avaliá-lo na Microsoft Store ou dar uma estrela no GitHub.",
    "Если yMux вам полезен, вы можете оценить его в Microsoft Store или поставить звезду на GitHub.",
    "yMux işinize yarıyorsa Microsoft Store'da puanlayabilir veya GitHub'da yıldız verebilirsiniz.",
    "Wenn yMux Ihnen nützt, können Sie es im Microsoft Store bewerten oder auf GitHub mit einem Stern versehen.",
    "Nếu yMux hữu ích với bạn, bạn có thể đánh giá nó trên Microsoft Store hoặc gắn sao trên GitHub.",
  ],
  "feedback.textGithub": [
    "If yMux is useful to you, you can star it on GitHub.",
    "yMux가 도움이 되었다면 GitHub에서 Star를 눌러 주실 수 있습니다.",
    "yMux がお役に立てていれば、GitHub でスターを付けることができます。",
    "如果 yMux 对您有帮助，可以在 GitHub 上点星标。",
    "यदि yMux आपके काम आता है, तो आप GitHub पर इसे स्टार दे सकते हैं।",
    "Si yMux te resulta útil, puedes darle una estrella en GitHub.",
    "Si yMux vous est utile, vous pouvez lui mettre une étoile sur GitHub.",
    "إذا كان yMux مفيدًا لك، يمكنك منحه نجمة على GitHub.",
    "Se o yMux for útil para você, pode dar uma estrela no GitHub.",
    "Если yMux вам полезен, вы можете поставить звезду на GitHub.",
    "yMux işinize yarıyorsa GitHub'da yıldız verebilirsiniz.",
    "Wenn yMux Ihnen nützt, können Sie es auf GitHub mit einem Stern versehen.",
    "Nếu yMux hữu ích với bạn, bạn có thể gắn sao cho nó trên GitHub.",
  ],
  "feedback.rate": ["Rate in the Store", "Store에서 평가", "Store で評価", "在 Store 中评分", "Store में रेट करें", "Valorar en la Store", "Noter dans le Store", "قيّم في المتجر", "Avaliar na Store", "Оценить в Store", "Store'da puanla", "Im Store bewerten", "Đánh giá trên Store"],
  "feedback.star": ["Star on GitHub", "GitHub에서 Star", "GitHub でスター", "在 GitHub 点星标", "GitHub पर स्टार", "Estrella en GitHub", "Étoile sur GitHub", "نجمة على GitHub", "Estrela no GitHub", "Звезда на GitHub", "GitHub'da yıldız", "Stern auf GitHub", "Gắn sao trên GitHub"],
  "feedback.later": ["Later", "나중에", "あとで", "稍后", "बाद में", "Más tarde", "Plus tard", "لاحقًا", "Depois", "Позже", "Sonra", "Später", "Để sau"],
  "feedback.never": ["Don't ask again", "다시 묻지 않기", "今後表示しない", "不再询问", "दोबारा न पूछें", "No volver a preguntar", "Ne plus demander", "عدم السؤال مجددًا", "Não perguntar novamente", "Больше не спрашивать", "Bir daha sorma", "Nicht mehr fragen", "Không hỏi lại"],
  "feedback.opened": ["opened", "열림", "開きました", "已打开", "खुल गया", "abierto", "ouvert", "تم الفتح", "aberto", "открыто", "açıldı", "geöffnet", "đã mở"],
  "feedback.close": ["Close", "닫기", "閉じる", "关闭", "बंद करें", "Cerrar", "Fermer", "إغلاق", "Fechar", "Закрыть", "Kapat", "Schließen", "Đóng"],
  "settings.general.rateStore": ["Rate in the Microsoft Store", "Microsoft Store에서 평가", "Microsoft Store で評価", "在 Microsoft Store 中评分", "Microsoft Store में रेट करें", "Valorar en Microsoft Store", "Noter dans le Microsoft Store", "قيّم في Microsoft Store", "Avaliar na Microsoft Store", "Оценить в Microsoft Store", "Microsoft Store'da puanla", "Im Microsoft Store bewerten", "Đánh giá trên Microsoft Store"],
};

export const feedbackStrings: Record<string, Partial<Record<Lang, string>>> = {};
for (const [key, values] of Object.entries(rows)) {
  const entry: Partial<Record<Lang, string>> = {};
  languages.forEach((lang, index) => {
    entry[lang] = values[index];
  });
  feedbackStrings[key] = entry;
}

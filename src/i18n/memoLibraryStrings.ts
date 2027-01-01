// The side panel's memos view (all 13 languages).
// Row order: en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi.
import type { Lang } from "./i18n";

const languages = ["en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi"] as const;

const rows: Readonly<Record<string, readonly string[]>> = {
  "memoLib.title": ["Memos", "메모", "メモ", "便签", "मेमो", "Notas", "Mémos", "المذكرات", "Memorandos", "Заметки", "Notlar", "Memos", "Ghi chú"],
  "memoLib.new": ["+ New memo", "+ 새 메모", "+ 新しいメモ", "+ 新建便签", "+ नया मेमो", "+ Nueva nota", "+ Nouveau mémo", "+ مذكرة جديدة", "+ Novo memorando", "+ Новая заметка", "+ Yeni not", "+ Neues Memo", "+ Ghi chú mới"],
  "memoLib.empty": [
    "No memos yet. They are shared by every workspace.",
    "아직 메모가 없습니다. 메모는 모든 워크스페이스에서 함께 씁니다.",
    "まだメモがありません。メモはすべてのワークスペースで共有されます。",
    "还没有便签。便签在所有工作区之间共享。",
    "अभी कोई मेमो नहीं है। मेमो सभी वर्कस्पेस में साझा होते हैं।",
    "Aún no hay notas. Se comparten entre todos los espacios de trabajo.",
    "Aucun mémo pour l'instant. Ils sont partagés par tous les espaces de travail.",
    "لا توجد مذكرات بعد. المذكرات مشتركة بين كل مساحات العمل.",
    "Ainda não há memorandos. Eles são compartilhados por todos os espaços de trabalho.",
    "Заметок пока нет. Они общие для всех рабочих пространств.",
    "Henüz not yok. Notlar tüm çalışma alanlarında ortaktır.",
    "Noch keine Memos. Sie gelten in allen Arbeitsbereichen.",
    "Chưa có ghi chú. Ghi chú được dùng chung cho mọi không gian làm việc.",
  ],
  "memoLib.delete": ["Delete memo", "메모 삭제", "メモを削除", "删除便签", "मेमो हटाएँ", "Eliminar nota", "Supprimer le mémo", "حذف المذكرة", "Excluir memorando", "Удалить заметку", "Notu sil", "Memo löschen", "Xóa ghi chú"],
  "memoLib.deleted": [
    "Memo deleted. Click to undo.",
    "메모를 삭제했습니다. 눌러서 되돌리기.",
    "メモを削除しました。クリックで元に戻します。",
    "便签已删除。点击撤销。",
    "मेमो हटाया गया। वापस लाने के लिए क्लिक करें।",
    "Nota eliminada. Haz clic para deshacer.",
    "Mémo supprimé. Cliquez pour annuler.",
    "تم حذف المذكرة. انقر للتراجع.",
    "Memorando excluído. Clique para desfazer.",
    "Заметка удалена. Нажмите, чтобы отменить.",
    "Not silindi. Geri almak için tıklayın.",
    "Memo gelöscht. Zum Rückgängigmachen klicken.",
    "Đã xóa ghi chú. Bấm để hoàn tác.",
  ],
  "memoLib.saveFailed": [
    "Could not save. It is tried again on your next edit.",
    "저장하지 못했습니다. 다음에 편집할 때 다시 시도합니다.",
    "保存できませんでした。次の編集時に再試行します。",
    "无法保存。下次编辑时会重试。",
    "सहेजा नहीं जा सका। अगले संपादन पर फिर कोशिश होगी।",
    "No se pudo guardar. Se reintentará con tu próxima edición.",
    "Enregistrement impossible. Nouvel essai à la prochaine modification.",
    "تعذّر الحفظ. ستُعاد المحاولة عند التعديل التالي.",
    "Não foi possível salvar. Nova tentativa na próxima edição.",
    "Не удалось сохранить. Повторим при следующем изменении.",
    "Kaydedilemedi. Sonraki düzenlemede yeniden denenir.",
    "Speichern fehlgeschlagen. Bei der nächsten Änderung wird es erneut versucht.",
    "Không lưu được. Sẽ thử lại ở lần sửa tiếp theo.",
  ],
  "memoLib.deleteFailed": ["Could not delete the memo.", "메모를 삭제하지 못했습니다.", "メモを削除できませんでした。", "无法删除便签。", "मेमो हटाया नहीं जा सका।", "No se pudo eliminar la nota.", "Impossible de supprimer le mémo.", "تعذّر حذف المذكرة.", "Não foi possível excluir o memorando.", "Не удалось удалить заметку.", "Not silinemedi.", "Memo konnte nicht gelöscht werden.", "Không xóa được ghi chú."],
  "memoLib.readOnly": [
    "The memo file could not be read, or is from a newer yMux. Nothing can be changed.",
    "메모 파일을 읽을 수 없거나 더 새 버전의 yMux에서 만든 파일입니다. 변경할 수 없습니다.",
    "メモのファイルを読み込めないか、新しい yMux で作られたものです。変更できません。",
    "无法读取便签文件，或它来自更新版本的 yMux。无法进行任何更改。",
    "मेमो फ़ाइल पढ़ी नहीं जा सकी, या यह नए yMux की है। कुछ भी बदला नहीं जा सकता।",
    "No se pudo leer el archivo de notas, o es de un yMux más reciente. No se puede cambiar nada.",
    "Le fichier des mémos est illisible ou provient d'un yMux plus récent. Rien ne peut être modifié.",
    "تعذّرت قراءة ملف المذكرات، أو أنه من إصدار أحدث من yMux. لا يمكن تغيير أي شيء.",
    "Não foi possível ler o arquivo de memorandos, ou ele é de um yMux mais novo. Nada pode ser alterado.",
    "Файл заметок не читается или создан более новой версией yMux. Изменения невозможны.",
    "Not dosyası okunamadı veya daha yeni bir yMux sürümünden. Hiçbir şey değiştirilemez.",
    "Die Memo-Datei ist nicht lesbar oder stammt von einem neueren yMux. Änderungen sind nicht möglich.",
    "Không đọc được tệp ghi chú, hoặc tệp thuộc yMux mới hơn. Không thể thay đổi.",
  ],
  "memoLib.command": ["Open memos", "메모 열기", "メモを開く", "打开便签", "मेमो खोलें", "Abrir notas", "Ouvrir les mémos", "فتح المذكرات", "Abrir memorandos", "Открыть заметки", "Notları aç", "Memos öffnen", "Mở ghi chú"],
};

export const memoLibraryStrings: Record<string, Partial<Record<Lang, string>>> = {};
for (const [key, values] of Object.entries(rows)) {
  const entry: Partial<Record<Lang, string>> = {};
  languages.forEach((lang, index) => {
    entry[lang] = values[index];
  });
  memoLibraryStrings[key] = entry;
}

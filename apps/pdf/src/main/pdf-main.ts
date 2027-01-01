import { randomUUID } from 'node:crypto'
import { existsSync, watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { link, lstat, open, readFile, unlink } from 'node:fs/promises'
import { dirname, join, basename, extname } from 'node:path'
import { BrowserWindow, WebContentsView, dialog, ipcMain, nativeTheme, shell } from 'electron'
import type { WebContents } from 'electron'
import {
  atomicWriteFile,
  safeExternalUrl,
  showOpenDialogWithMemory,
  showSaveDialogWithMemory,
} from '@arareader/electron-utils'
import { createI18n, getUiLang } from '@arareader/i18n'
import { PDFDocument } from 'pdf-lib'
import { PDF_CHANNELS, PDF_SOURCE_VERSION_REQUIRED_ERROR } from '../shared/ipc'
import type {
  A11yCheckRequest,
  A11yFixRequest,
  A11yFixResult,
  A11yCheckResult,
  CombinePdfsRequest,
  CombinePdfsResult,
  CompressDiscardPreviewRequest,
  CompressPdfStats,
  CompressPreviewRequest,
  CompressPreviewResult,
  CompressSaveRequest,
  CompressSaveResult,
  DuplicatePagesRequest,
  DuplicatePagesResult,
  BeginExportImagesRequest,
  BeginExportImagesResult,
  WriteExportImageRequest,
  WriteExportImageResult,
  FinishExportImagesRequest,
  FinishExportImagesResult,
  CancelExportImagesRequest,
  CancelExportImagesResult,
  ExportEmbeddedImagesRequest,
  ExportEmbeddedImagesResult,
  ExportTextRequest,
  ExportTextResult,
  ExtractPagesRequest,
  ExtractPagesResult,
  InsertBlankPageRequest,
  InsertBlankPageResult,
  InsertPdfRequest,
  InsertPdfResult,
  OcrEmbedTextRequest,
  OcrEmbedTextResult,
  OcrRunLocalRequest,
  SavePdfRequest,
  SavePdfResult,
  DeleteAnnotationsRequest,
  DeleteAnnotationsResult,
  SanitizePdfRequest,
  SanitizePreviewRequest,
  SanitizePreviewResult,
  SanitizeResult,
  SetOutlineRequest,
  SetOutlineResult,
  SplitPdfRequest,
  SplitPdfResult,
} from '../shared/ipc'
import {
  combinePdfsBytes,
  duplicatePagesWithCount,
  extractPagesBytes,
  insertBlankPageWithIndex,
  insertPdfBytes,
  savePdfToPath,
  sanitizePdfBytes,
  scanSanitizeCounts,
  splitPdfBytes,
} from './save-pdf'
import { applyOutline } from './outline-writer'
import { collectA11yReport, fixA11yMetadataBytes } from './a11y-check'
import { deleteAnnotsBytes } from './delete-annots'
import { collectEmbeddedImages } from './extract-images'
import { compressPdfBytes, resolveCompressOptions } from './compress-pdf'
import { createElectronImageRecompressor } from './electron-image-recompressor'
import { getOcrCapability, runLocalOcr } from './ocr-engine'
import { embedOcrTextLayerBytes } from './ocr-pdf'
import { assertPdfFileAtVersion, pdfSourceVersion, readPdfSourceAtVersion } from './source-version'

const tDlg = createI18n({
  zh: {
    dlgExportImages: '导出图片到文件夹',
    dlgExtract: '抽取页面为 PDF',
    dlgInsert: '选择要插入的 PDF',
    dlgSplit: '拆分 PDF 到文件夹',
    dlgCombine: '合并 PDF 文件',
    dlgCompress: '保存压缩后的 PDF',
    dlgOcrSave: '保存可搜索 PDF',
    filterPdf: 'PDF 文档',
    filterText: '文本文件',
    dlgExportText: '导出文本',
    closeUnsavedMsg: '此 PDF 有未保存的更改。',
    closeUnsavedDetail: '关闭前是否保存？',
    btnSave: '保存',
    btnDontSave: '不保存',
    btnCancel: '取消',
  },
  en: {
    dlgExportImages: 'Export Images to Folder',
    dlgExtract: 'Extract Pages as PDF',
    dlgInsert: 'Choose a PDF to Insert',
    dlgSplit: 'Split PDF into Folder',
    dlgCombine: 'Combine PDF Files',
    dlgCompress: 'Save Compressed PDF',
    dlgOcrSave: 'Save Searchable PDF',
    filterPdf: 'PDF Documents',
    filterText: 'Text Files',
    dlgExportText: 'Export Text',
    closeUnsavedMsg: 'This PDF has unsaved changes.',
    closeUnsavedDetail: 'Do you want to save them before closing?',
    btnSave: 'Save',
    btnDontSave: "Don't Save",
    btnCancel: 'Cancel',
  },
  ja: {
    dlgExportImages: '画像をフォルダに書き出す',
    dlgExtract: 'ページを PDF として抽出',
    dlgInsert: '挿入する PDF を選択',
    dlgSplit: 'PDF をフォルダに分割',
    dlgCombine: 'PDF ファイルを結合',
    dlgCompress: '圧縮した PDF を保存',
    dlgOcrSave: '検索可能な PDF を保存',
    filterPdf: 'PDF ドキュメント',
    filterText: 'テキストファイル',
    dlgExportText: 'テキストを書き出し',
    closeUnsavedMsg: 'この PDF に未保存の変更があります。',
    closeUnsavedDetail: '閉じる前に保存しますか？',
    btnSave: '保存',
    btnDontSave: '保存しない',
    btnCancel: 'キャンセル',
  },
  ko: {
    dlgExportImages: '이미지를 폴더로 내보내기',
    dlgExtract: '페이지를 PDF로 추출',
    dlgInsert: '삽입할 PDF 선택',
    dlgSplit: 'PDF를 폴더로 분할',
    dlgCombine: 'PDF 파일 병합',
    dlgCompress: '압축된 PDF 저장',
    dlgOcrSave: '검색 가능한 PDF 저장',
    filterPdf: 'PDF 문서',
    filterText: '텍스트 파일',
    dlgExportText: '텍스트 내보내기',
    closeUnsavedMsg: '이 PDF에 저장하지 않은 변경 사항이 있습니다.',
    closeUnsavedDetail: '닫기 전에 저장하시겠습니까?',
    btnSave: '저장',
    btnDontSave: '저장 안 함',
    btnCancel: '취소',
  },
  fr: {
    dlgExportImages: 'Exporter les images vers un dossier',
    dlgExtract: 'Extraire les pages en PDF',
    dlgInsert: 'Choisir un PDF à insérer',
    dlgSplit: 'Diviser le PDF dans un dossier',
    dlgCombine: 'Combiner des fichiers PDF',
    dlgCompress: 'Enregistrer le PDF compressé',
    dlgOcrSave: 'Enregistrer le PDF interrogeable',
    filterPdf: 'Documents PDF',
    filterText: 'Fichiers texte',
    dlgExportText: 'Exporter le texte',
    closeUnsavedMsg: 'Ce PDF contient des modifications non enregistrées.',
    closeUnsavedDetail: 'Voulez-vous les enregistrer avant de fermer ?',
    btnSave: 'Enregistrer',
    btnDontSave: 'Ne pas enregistrer',
    btnCancel: 'Annuler',
  },
  de: {
    dlgExportImages: 'Bilder in Ordner exportieren',
    dlgExtract: 'Seiten als PDF extrahieren',
    dlgInsert: 'Einzufügendes PDF wählen',
    dlgSplit: 'PDF in Ordner aufteilen',
    dlgCombine: 'PDF-Dateien zusammenführen',
    dlgCompress: 'Komprimiertes PDF speichern',
    dlgOcrSave: 'Durchsuchbares PDF speichern',
    filterPdf: 'PDF-Dokumente',
    filterText: 'Textdateien',
    dlgExportText: 'Text exportieren',
    closeUnsavedMsg: 'Dieses PDF enthält ungespeicherte Änderungen.',
    closeUnsavedDetail: 'Vor dem Schließen speichern?',
    btnSave: 'Speichern',
    btnDontSave: 'Nicht speichern',
    btnCancel: 'Abbrechen',
  },
  es: {
    dlgExportImages: 'Exportar imágenes a una carpeta',
    dlgExtract: 'Extraer páginas como PDF',
    dlgInsert: 'Elegir un PDF para insertar',
    dlgSplit: 'Dividir PDF en carpeta',
    dlgCombine: 'Combinar archivos PDF',
    dlgCompress: 'Guardar PDF comprimido',
    dlgOcrSave: 'Guardar PDF buscable',
    filterPdf: 'Documentos PDF',
    filterText: 'Archivos de texto',
    dlgExportText: 'Exportar texto',
    closeUnsavedMsg: 'Este PDF tiene cambios sin guardar.',
    closeUnsavedDetail: '¿Quieres guardarlos antes de cerrar?',
    btnSave: 'Guardar',
    btnDontSave: 'No guardar',
    btnCancel: 'Cancelar',
  },
  th: {
    dlgExportImages: 'ส่งออกรูปภาพไปยังโฟลเดอร์',
    dlgExtract: 'แยกหน้าเป็น PDF',
    dlgInsert: 'เลือก PDF ที่จะแทรก',
    dlgSplit: 'แยก PDF ไปยังโฟลเดอร์',
    dlgCombine: 'รวมไฟล์ PDF',
    dlgCompress: 'บันทึก PDF ที่บีบอัด',
    dlgOcrSave: 'บันทึก PDF ที่ค้นหาได้',
    filterPdf: 'เอกสาร PDF',
    filterText: 'ไฟล์ข้อความ',
    dlgExportText: 'ส่งออกข้อความ',
    closeUnsavedMsg: 'PDF นี้มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก',
    closeUnsavedDetail: 'ต้องการบันทึกก่อนปิดหรือไม่?',
    btnSave: 'บันทึก',
    btnDontSave: 'ไม่บันทึก',
    btnCancel: 'ยกเลิก',
  },
  id: {
    dlgExportImages: 'Ekspor gambar ke folder',
    dlgExtract: 'Ekstrak halaman sebagai PDF',
    dlgInsert: 'Pilih PDF untuk disisipkan',
    dlgSplit: 'Pisah PDF ke Folder',
    dlgCombine: 'Gabung Berkas PDF',
    dlgCompress: 'Simpan PDF Terkompresi',
    dlgOcrSave: 'Simpan PDF Searchable',
    filterPdf: 'Dokumen PDF',
    filterText: 'File Teks',
    dlgExportText: 'Ekspor Teks',
    closeUnsavedMsg: 'PDF ini memiliki perubahan yang belum disimpan.',
    closeUnsavedDetail: 'Simpan sebelum menutup?',
    btnSave: 'Simpan',
    btnDontSave: 'Jangan Simpan',
    btnCancel: 'Batal',
  },
  ru: {
    dlgExportImages: 'Экспорт изображений в папку',
    dlgExtract: 'Извлечь страницы в PDF',
    dlgInsert: 'Выберите PDF для вставки',
    dlgSplit: 'Разделить PDF в папку',
    dlgCombine: 'Объединить файлы PDF',
    dlgCompress: 'Сохранить сжатый PDF',
    dlgOcrSave: 'Сохранить PDF с текстом',
    filterPdf: 'Документы PDF',
    filterText: 'Текстовые файлы',
    dlgExportText: 'Экспорт текста',
    closeUnsavedMsg: 'В этом PDF есть несохранённые изменения.',
    closeUnsavedDetail: 'Сохранить их перед закрытием?',
    btnSave: 'Сохранить',
    btnDontSave: 'Не сохранять',
    btnCancel: 'Отмена',
  },
  ar: {
    dlgExportImages: 'تصدير الصور إلى مجلد',
    dlgExtract: 'استخراج الصفحات كملف PDF',
    dlgInsert: 'اختر PDF للإدراج',
    dlgSplit: 'تقسيم PDF إلى مجلد',
    dlgCombine: 'دمج ملفات PDF',
    dlgCompress: 'حفظ PDF المضغوط',
    dlgOcrSave: 'حفظ PDF قابل للبحث',
    filterPdf: 'مستندات PDF',
    filterText: 'ملفات نصية',
    dlgExportText: 'تصدير النص',
    closeUnsavedMsg: 'يحتوي هذا الـ PDF على تغييرات غير محفوظة.',
    closeUnsavedDetail: 'هل تريد حفظها قبل الإغلاق؟',
    btnSave: 'حفظ',
    btnDontSave: 'عدم الحفظ',
    btnCancel: 'إلغاء',
  },
  pt: {
    dlgExportImages: 'Exportar imagens para pasta',
    dlgExtract: 'Extrair páginas como PDF',
    dlgInsert: 'Escolher um PDF para inserir',
    dlgSplit: 'Dividir PDF em pasta',
    dlgCombine: 'Combinar arquivos PDF',
    dlgCompress: 'Salvar PDF compactado',
    dlgOcrSave: 'Salvar PDF pesquisável',
    filterPdf: 'Documentos PDF',
    filterText: 'Arquivos de texto',
    dlgExportText: 'Exportar texto',
    closeUnsavedMsg: 'Este PDF tem alterações não salvas.',
    closeUnsavedDetail: 'Deseja salvá-las antes de fechar?',
    btnSave: 'Salvar',
    btnDontSave: 'Não Salvar',
    btnCancel: 'Cancelar',
  },
  it: {
    dlgExportImages: 'Esporta immagini in una cartella',
    dlgExtract: 'Estrai pagine come PDF',
    dlgInsert: 'Scegli un PDF da inserire',
    dlgSplit: 'Dividi PDF in cartella',
    dlgCombine: 'Combina file PDF',
    dlgCompress: 'Salva PDF compresso',
    dlgOcrSave: 'Salva PDF ricercabile',
    filterPdf: 'Documenti PDF',
    filterText: 'File di testo',
    dlgExportText: 'Esporta testo',
    closeUnsavedMsg: 'Questo PDF contiene modifiche non salvate.',
    closeUnsavedDetail: 'Vuoi salvarle prima di chiudere?',
    btnSave: 'Salva',
    btnDontSave: 'Non salvare',
    btnCancel: 'Annulla',
  },
  pl: {
    dlgExportImages: 'Eksportuj obrazy do folderu',
    dlgExtract: 'Wyodrębnij strony jako PDF',
    dlgInsert: 'Wybierz PDF do wstawienia',
    dlgSplit: 'Podziel PDF do folderu',
    dlgCombine: 'Połącz pliki PDF',
    dlgCompress: 'Zapisz skompresowany PDF',
    dlgOcrSave: 'Zapisz przeszukiwalny PDF',
    filterPdf: 'Dokumenty PDF',
    filterText: 'Pliki tekstowe',
    dlgExportText: 'Eksportuj tekst',
    closeUnsavedMsg: 'Ten PDF ma niezapisane zmiany.',
    closeUnsavedDetail: 'Czy zapisać je przed zamknięciem?',
    btnSave: 'Zapisz',
    btnDontSave: 'Nie zapisuj',
    btnCancel: 'Anuluj',
  },
  nl: {
    dlgExportImages: 'Afbeeldingen naar map exporteren',
    dlgExtract: "Pagina's extraheren als PDF",
    dlgInsert: 'Kies een PDF om in te voegen',
    dlgSplit: 'PDF splitsen naar map',
    dlgCombine: 'PDF-bestanden samenvoegen',
    dlgCompress: 'Gecomprimeerde PDF opslaan',
    dlgOcrSave: 'Doorzoekbare PDF opslaan',
    filterPdf: 'PDF-documenten',
    filterText: 'Tekstbestanden',
    dlgExportText: 'Tekst exporteren',
    closeUnsavedMsg: 'Deze PDF bevat niet-opgeslagen wijzigingen.',
    closeUnsavedDetail: 'Wilt u ze opslaan voordat u sluit?',
    btnSave: 'Opslaan',
    btnDontSave: 'Niet opslaan',
    btnCancel: 'Annuleren',
  },
  ms: {
    dlgExportImages: 'Eksport imej ke folder',
    dlgExtract: 'Ekstrak halaman sebagai PDF',
    dlgInsert: 'Pilih PDF untuk disisipkan',
    dlgSplit: 'Pisah PDF ke folder',
    dlgCombine: 'Gabung fail PDF',
    dlgCompress: 'Simpan PDF Dimampatkan',
    dlgOcrSave: 'Simpan PDF Boleh Dicari',
    filterPdf: 'Dokumen PDF',
    filterText: 'Fail teks',
    dlgExportText: 'Eksport teks',
    closeUnsavedMsg: 'PDF ini mempunyai perubahan yang belum disimpan.',
    closeUnsavedDetail: 'Simpan sebelum menutup?',
    btnSave: 'Simpan',
    btnDontSave: 'Jangan Simpan',
    btnCancel: 'Batal',
  },
  he: {
    dlgExportImages: 'ייצוא תמונות לתיקייה',
    dlgExtract: 'חילוץ עמודים כ-PDF',
    dlgInsert: 'בחרו PDF להוספה',
    dlgSplit: 'פיצול PDF לתיקייה',
    dlgCombine: 'מיזוג קובצי PDF',
    dlgCompress: 'שמירת PDF דחוס',
    dlgOcrSave: 'שמירת PDF ניתן לחיפוש',
    filterPdf: 'מסמכי PDF',
    filterText: 'קובצי טקסט',
    dlgExportText: 'ייצוא טקסט',
    closeUnsavedMsg: 'ב-PDF הזה יש שינויים שלא נשמרו.',
    closeUnsavedDetail: 'האם לשמור אותם לפני הסגירה?',
    btnSave: 'שמירה',
    btnDontSave: 'אל תשמור',
    btnCancel: 'ביטול',
  },
  hi: {
    dlgExportImages: 'चित्र फ़ोल्डर में निर्यात करें',
    dlgExtract: 'पृष्ठों को PDF के रूप में निकालें',
    dlgInsert: 'सम्मिलित करने के लिए PDF चुनें',
    dlgSplit: 'PDF को फ़ोल्डर में विभाजित करें',
    dlgCombine: 'PDF फ़ाइलें संयोजित करें',
    dlgCompress: 'संपीड़ित PDF सहेजें',
    dlgOcrSave: 'खोजने योग्य PDF सहेजें',
    filterPdf: 'PDF दस्तावेज़',
    filterText: 'टेक्स्ट फ़ाइलें',
    dlgExportText: 'टेक्स्ट निर्यात करें',
    closeUnsavedMsg: 'इस PDF में सहेजे नहीं गए परिवर्तन हैं।',
    closeUnsavedDetail: 'क्या बंद करने से पहले उन्हें सहेजना चाहते हैं?',
    btnSave: 'सहेजें',
    btnDontSave: 'न सहेजें',
    btnCancel: 'रद्द करें',
  },
  'zh-TW': {
    dlgExportImages: '匯出圖片到資料夾',
    dlgExtract: '擷取頁面為 PDF',
    dlgInsert: '選擇要插入的 PDF',
    dlgSplit: '拆分 PDF 到資料夾',
    dlgCombine: '合併 PDF 檔案',
    dlgCompress: '儲存壓縮後的 PDF',
    dlgOcrSave: '儲存可搜尋 PDF',
    filterPdf: 'PDF 文件',
    filterText: '文字檔',
    dlgExportText: '匯出文字',
    closeUnsavedMsg: '此 PDF 有未儲存的變更。',
    closeUnsavedDetail: '關閉前是否儲存？',
    btnSave: '儲存',
    btnDontSave: '不儲存',
    btnCancel: '取消',
  },
})
type DlgKey =
  | 'dlgExportImages'
  | 'dlgExportText'
  | 'dlgExtract'
  | 'dlgInsert'
  | 'dlgSplit'
  | 'dlgCombine'
  | 'dlgCompress'
  | 'dlgOcrSave'
  | 'filterPdf'
  | 'filterText'
  | 'closeUnsavedMsg'
  | 'closeUnsavedDetail'
  | 'btnSave'
  | 'btnDontSave'
  | 'btnCancel'
const tm = (key: DlgKey) => tDlg(getUiLang(), key)

interface RuntimePaths {
  preloadPath: string
  rendererUrl?: string
  rendererFile?: string
}

let runtime: RuntimePaths = { preloadPath: '' }

export function configurePdfRuntime(paths: RuntimePaths): void {
  runtime = paths
}

/** Open path per view, queued at tab creation; the renderer consumes it after mount
 * (avoids did-finish-load races). Kept until the view is destroyed: a reload
 * (View > Reload) remounts the renderer and consumes again — a one-shot entry
 * would strand the tab on "No file to open". */
const openPathByWc = new Map<number, string>()
/** File paths granted to each view — readFile only allows these */
const allowedByWc = new Map<number, Set<string>>()
/** Unsaved-changes flags mirrored from the renderer; drives the save prompt before closing a tab/window */
const dirtyByWc = new Set<number>()
/** Views that have mounted the renderer and can answer the close handshake. */
const readyByWc = new Set<number>()
const closeSaveWaiters = new Map<number, (ok: boolean) => void>()
const closePromptWaiters = new Map<number, (ready: boolean) => void>()

/** One file watcher per view: the path it was granted, the OS handle, and the pending debounce */
interface ViewWatch {
  path: string
  /** Absent between a re-arm and the new handle, and once the file has gone */
  watcher?: FSWatcher
  timer?: NodeJS.Timeout
}
/** Watches the granted file so an external rebuild (LaTeX, Typst) can reload the tab in place */
const watchByWc = new Map<number, ViewWatch>()
/** A save writes, renames, then writes again; one event per settled change is enough */
const WATCH_DEBOUNCE_MS = 300
/** An atomic replace invalidates the OS handle, so the watcher is re-armed after the burst */
const WATCH_REARM_MS = 150

interface PngExportSession {
  dir: string
  paths: string[]
  published: { path: string; dev: bigint; ino: bigint }[]
  nextIndex: number
  closed: boolean
  pendingWrite?: Promise<void>
  cleanup?: Promise<void>
}

/** Sessions are scoped to the sender WebContents; the renderer never supplies an output path. */
const pngExportsByWc = new Map<number, Map<string, PngExportSession>>()

interface CachedCompressPreview {
  previewId: string
  path: string
  optionsKey: string
  bytes: Uint8Array
  stats: CompressPdfStats
}
const compressPreviewsByWc = new Map<number, CachedCompressPreview>()

async function publishPngNoClobber(
  session: PngExportSession,
  target: string,
  bytes: Buffer,
): Promise<void> {
  const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`)
  try {
    await atomicWriteFile(temp, bytes)
    const { dev, ino } = await lstat(temp, { bigint: true })
    try {
      // A same-directory hard link publishes only the complete file and fails atomically if the
      // destination appeared after the initial collision scan.
      await link(temp, target)
      session.published.push({ path: target, dev, ino })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        throw new Error(`pdf: file already exists: ${target}`, { cause: err })
      }
      // FAT32/exFAT and some SMB/WebDAV mounts do not support hard links; fall back to O_CREAT|O_EXCL.
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'ENOSYS') {
        let fh
        try {
          fh = await open(target, 'wx')
          await fh.writeFile(bytes)
        } catch (openErr) {
          if ((openErr as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(`pdf: file already exists: ${target}`, { cause: openErr })
          }
          throw openErr
        } finally {
          await fh?.close()
        }
        const stat = await lstat(target, { bigint: true })
        session.published.push({ path: target, dev: stat.dev, ino: stat.ino })
        return
      }
      throw err
    }
  } finally {
    try {
      await unlink(temp)
    } catch {
      // A failed write can leave no temporary file; cleanup is best effort.
    }
  }
}

function removePngExport(session: PngExportSession): Promise<void> {
  session.closed = true
  session.cleanup ??= (async () => {
    try {
      await session.pendingWrite
    } catch {
      // A failed page write still needs the previous successful pages removed.
    }
    for (const published of session.published) {
      try {
        const current = await lstat(published.path, { bigint: true })
        // shortcut: identity can change between lstat and unlink; use OS conditional unlink if available.
        if (
          published.ino !== 0n &&
          current.isFile() &&
          current.dev === published.dev &&
          current.ino === published.ino
        ) {
          await unlink(published.path)
        }
      } catch {
        // Preserve the export error; cleanup is best effort.
      }
    }
  })()
  return session.cleanup
}

function getPngExport(wcId: number, exportId: unknown): PngExportSession | undefined {
  return typeof exportId === 'string' ? pngExportsByWc.get(wcId)?.get(exportId) : undefined
}

function forgetPngExport(wcId: number, exportId: string): void {
  const sessions = pngExportsByWc.get(wcId)
  sessions?.delete(exportId)
  if (sessions?.size === 0) pngExportsByWc.delete(wcId)
}

async function abortPngExport(wcId: number, exportId: string, session: PngExportSession) {
  forgetPngExport(wcId, exportId)
  await removePngExport(session)
}

function closeWatch(wcId: number): void {
  const entry = watchByWc.get(wcId)
  if (!entry) return
  if (entry.timer) clearTimeout(entry.timer)
  entry.watcher?.close()
  watchByWc.delete(wcId)
}

/**
 * Watch the file this view was granted. Re-reading the same path (every reload does) keeps the
 * existing watcher; a different path replaces it. Only granted paths are watched — the callers
 * are the grant-checked read paths — and a change is reported back to that view alone.
 */
function ensureWatch(wc: WebContents, path: string): void {
  const previous = watchByWc.get(wc.id)
  if (previous?.path === path) return
  if (previous) closeWatch(wc.id)

  const wcId = wc.id
  const entry: ViewWatch = { path }
  watchByWc.set(wcId, entry)

  const arm = (): void => {
    try {
      const watcher = watch(path, { persistent: false }, changed)
      watcher.on('error', () => closeWatch(wcId))
      entry.watcher = watcher
    } catch {
      // The file is gone (or unreadable): stop watching rather than retry forever
      closeWatch(wcId)
    }
  }

  const changed = (): void => {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      // The view may have closed, or another path may have replaced this watch
      if (watchByWc.get(wcId) !== entry) return
      if (wc.isDestroyed()) {
        closeWatch(wcId)
        return
      }
      wc.send(PDF_CHANNELS.fileChanged, path)
      // Re-arm: the handle the event came through may point at a file that no longer exists
      entry.watcher?.close()
      entry.watcher = undefined
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        if (watchByWc.get(wcId) === entry) arm()
      }, WATCH_REARM_MS)
    }, WATCH_DEBOUNCE_MS)
  }

  arm()
}

/** Notified after a save lands on a path other than the source (Save As); the host uses it to
    retitle the tab and record the recents entry. Installed by the desktop host. */
let pdfFileSavedHook: ((contents: WebContents, filePath: string) => void) | null = null
/** host callback for OS file drops inside a PDF view (open in a new tab) */
let pdfOpenPathHandler: ((filePath: string) => void) | null = null

export function setPdfFileSavedHook(
  hook: ((contents: WebContents, filePath: string) => void) | null,
): void {
  pdfFileSavedHook = hook
}

export function setPdfOpenPathHandler(handler: ((filePath: string) => void) | null): void {
  pdfOpenPathHandler = handler
}

export function pdfIsDirty(webContentsId: number): boolean {
  return dirtyByWc.has(webContentsId)
}

export function isPdfPathGranted(webContentsId: number, filePath: string): boolean {
  return allowedByWc.get(webContentsId)?.has(filePath) === true
}

/**
 * Close guard for the PDF renderer. Clean tabs are approved; dirty tabs prompt
 * for Save / Don't Save / Cancel. `discarded` lets a cancelled whole-window close
 * preserve a prior Don't Save choice without allowing a later unattended write.
 */
export interface PdfCloseDecision {
  approved: boolean
  discarded: boolean
}

export async function requestPdfClose(
  contents: WebContents,
  parent?: BrowserWindow | null,
): Promise<PdfCloseDecision> {
  if (contents.isDestroyed()) return { approved: true, discarded: false }
  if (!readyByWc.has(contents.id)) {
    return { approved: !dirtyByWc.has(contents.id), discarded: false }
  }

  let keepPaused = false
  try {
    if (!(await pauseAutosaveAndWait(contents))) return { approved: false, discarded: false }
    if (contents.isDestroyed() || !dirtyByWc.has(contents.id)) {
      keepPaused = true
      return { approved: true, discarded: false }
    }

    const options = {
      type: 'warning' as const,
      message: tm('closeUnsavedMsg'),
      detail: tm('closeUnsavedDetail'),
      buttons: [tm('btnSave'), tm('btnDontSave'), tm('btnCancel')],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    }
    const { response } =
      parent && !parent.isDestroyed()
        ? await dialog.showMessageBox(parent, options)
        : await dialog.showMessageBox(options)
    if (response === 2) return { approved: false, discarded: false }
    if (response === 1) {
      keepPaused = true
      return { approved: true, discarded: true }
    }
    const saved = await requestRendererSave(contents)
    keepPaused = saved
    return { approved: saved, discarded: false }
  } finally {
    if (!keepPaused) resumePdfClosePrompt(contents)
  }
}

/** Resume autosave for tabs approved earlier in a whole-window close that is later cancelled. */
export function resumePdfClosePrompt(contents: WebContents, discardAutosave = false): void {
  if (contents.isDestroyed()) return
  try {
    contents.send(PDF_CHANNELS.closePromptChanged, false, discardAutosave)
  } catch {
    /* The view can be torn down between isDestroyed() and send(). */
  }
}

function pauseAutosaveAndWait(contents: WebContents): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      closePromptWaiters.delete(contents.id)
      resolve(false)
    }, 120_000)
    closePromptWaiters.set(contents.id, (ready) => {
      clearTimeout(timer)
      resolve(ready)
    })
    try {
      contents.send(PDF_CHANNELS.closePromptChanged, true)
    } catch {
      clearTimeout(timer)
      closePromptWaiters.delete(contents.id)
      resolve(false)
    }
  })
}

function requestRendererSave(contents: WebContents): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      closeSaveWaiters.delete(contents.id)
      resolve(false)
    }, 120_000)
    closeSaveWaiters.set(contents.id, (ok) => {
      clearTimeout(timer)
      resolve(ok)
    })
    contents.send(PDF_CHANNELS.closeSaveRequest)
  })
}

let ipcRegistered = false

function registerPdfIpc(): void {
  if (ipcRegistered) return
  ipcRegistered = true

  ipcMain.handle(PDF_CHANNELS.consumePending, (e) => openPathByWc.get(e.sender.id) ?? null)

  ipcMain.on(PDF_CHANNELS.openInNewTab, (_event, path: unknown) => {
    if (typeof path === 'string' && /\.pdf$/i.test(path)) pdfOpenPathHandler?.(path)
  })

  ipcMain.handle(PDF_CHANNELS.readFile, async (e, path: unknown) => {
    if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
      throw new Error('pdf: path not granted to this view')
    }
    const buf = await readFile(path)
    // The version is derived from the exact bytes PDF.js receives, not watcher metadata.
    ensureWatch(e.sender, path)
    return {
      bytes: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      sourceVersion: pdfSourceVersion(buf),
    }
  })

  ipcMain.handle(PDF_CHANNELS.save, async (e, request: SavePdfRequest): Promise<SavePdfResult> => {
    const path = request?.path
    if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
      return { ok: false, error: 'pdf: path not granted to this view' }
    }
    // Save As writes a new file; only a path this view picked in the save dialog is writable
    if (
      typeof request.targetPath === 'string' &&
      !allowedByWc.get(e.sender.id)?.has(request.targetPath)
    ) {
      return { ok: false, error: 'pdf: save target not granted to this view' }
    }
    const target = typeof request.targetPath === 'string' ? request.targetPath : path
    if (typeof request.sourceVersion !== 'string' || request.sourceVersion.length === 0) {
      return { ok: false, error: PDF_SOURCE_VERSION_REQUIRED_ERROR }
    }
    try {
      await savePdfToPath(path, target, request, request.sourceVersion)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    if (typeof request.targetPath === 'string' && request.targetPath !== path) {
      // The view may have been destroyed while the write was in flight.
      if (openPathByWc.has(e.sender.id)) openPathByWc.set(e.sender.id, request.targetPath)
      try {
        pdfFileSavedHook?.(e.sender, request.targetPath)
      } catch (err) {
        return { ok: true, warning: err instanceof Error ? err.message : String(err) }
      }
    }
    return { ok: true }
  })

  ipcMain.handle(
    PDF_CHANNELS.pickSavePath,
    async (e, suggestedName: unknown): Promise<string | null> => {
      const suggested =
        typeof suggestedName === 'string' && suggestedName.trim() !== ''
          ? suggestedName
          : 'document.pdf'
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      const picked = await showSaveDialogWithMemory(dialog, win, {
        defaultPath: suggested.toLowerCase().endsWith('.pdf') ? suggested : `${suggested}.pdf`,
        filters: [{ name: tm('filterPdf'), extensions: ['pdf'] }],
      })
      if (picked.canceled || !picked.filePath || e.sender.isDestroyed()) return null
      // A bare name the user typed does not always get the extension appended; the grant below
      // must cover exactly the path that is returned
      const target = picked.filePath.toLowerCase().endsWith('.pdf')
        ? picked.filePath
        : `${picked.filePath}.pdf`
      const allowed = allowedByWc.get(e.sender.id)
      if (allowed) allowed.add(target)
      else allowedByWc.set(e.sender.id, new Set([target]))
      return target
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.extractPages,
    async (e, request: ExtractPagesRequest): Promise<ExtractPagesResult> => {
      const { path, pages, suggestedName } = request ?? {}
      if (
        typeof path !== 'string' ||
        !allowedByWc.get(e.sender.id)?.has(path) ||
        !Array.isArray(pages)
      ) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      const picked = await showSaveDialogWithMemory(dialog, win, {
        title: tm('dlgExtract'),
        defaultPath: join(dirname(path), String(suggestedName || 'pages.pdf')),
        filters: [{ name: tm('filterPdf'), extensions: ['pdf'] }],
      })
      if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }
      try {
        const bytes = await extractPagesBytes(new Uint8Array(await readFile(path)), pages)
        await atomicWriteFile(picked.filePath, bytes)
        return { ok: true, savedPath: picked.filePath }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.insertPdf,
    async (e, request: InsertPdfRequest): Promise<InsertPdfResult> => {
      const { path, afterPageIndex } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      const picked = await showOpenDialogWithMemory(dialog, win, {
        title: tm('dlgInsert'),
        filters: [{ name: tm('filterPdf'), extensions: ['pdf'] }],
        properties: ['openFile'],
      })
      const other = picked.filePaths[0]
      if (picked.canceled || !other) return { ok: true, canceled: true }
      try {
        const sourceBytes = await readPdfSourceAtVersion(path, request.sourceVersion)
        const { merged, count } = await insertPdfBytes(
          new Uint8Array(sourceBytes),
          new Uint8Array(await readFile(other)),
          typeof afterPageIndex === 'number' ? afterPageIndex : -1,
        )
        await assertPdfFileAtVersion(path, request.sourceVersion)
        await atomicWriteFile(path, merged)
        return { ok: true, insertedCount: count }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.insertBlankPage,
    async (e, request: InsertBlankPageRequest): Promise<InsertBlankPageResult> => {
      const { path, afterPageIndex } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      try {
        const sourceBytes = await readPdfSourceAtVersion(path, request.sourceVersion)
        const { bytes, pageIndex } = await insertBlankPageWithIndex(
          new Uint8Array(sourceBytes),
          typeof afterPageIndex === 'number' ? afterPageIndex : -1,
        )
        // Recheck before atomicWriteFile stages the replacement; another writer can still land
        // during staging, before the atomic rename.
        await assertPdfFileAtVersion(path, request.sourceVersion)
        await atomicWriteFile(path, bytes)
        return { ok: true, pageIndex }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.duplicatePages,
    async (e, request: DuplicatePagesRequest): Promise<DuplicatePagesResult> => {
      const { path, pageIndices } = request ?? {}
      if (
        typeof path !== 'string' ||
        !allowedByWc.get(e.sender.id)?.has(path) ||
        !Array.isArray(pageIndices) ||
        pageIndices.length === 0 ||
        pageIndices.some((idx) => typeof idx !== 'number')
      ) {
        return { ok: false, error: 'pdf: wrong duplicate-pages request for this view' }
      }
      try {
        const sourceBytes = await readPdfSourceAtVersion(path, request.sourceVersion)
        const { bytes, count } = await duplicatePagesWithCount(
          new Uint8Array(sourceBytes),
          pageIndices,
        )
        // Nothing valid to copy: leave the file alone instead of rewriting identical bytes
        if (count === 0) return { ok: true, count }
        await assertPdfFileAtVersion(path, request.sourceVersion)
        await atomicWriteFile(path, bytes)
        return { ok: true, count }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.splitPdf,
    async (e, request: SplitPdfRequest): Promise<SplitPdfResult> => {
      const { path, ranges, baseName } = request ?? {}
      if (
        typeof path !== 'string' ||
        !allowedByWc.get(e.sender.id)?.has(path) ||
        !Array.isArray(ranges) ||
        ranges.length === 0
      ) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      const picked = await showOpenDialogWithMemory(dialog, win, {
        title: tm('dlgSplit'),
        properties: ['openDirectory', 'createDirectory'],
      })
      const dir = picked.filePaths[0]
      if (picked.canceled || !dir) return { ok: true, canceled: true }

      const safeBase = String(baseName || 'part').replace(/[/\\:*?"<>|]/g, '_')
      const width = String(ranges.length).length
      const targets = ranges.map((_, i) =>
        join(dir, `${safeBase}-${String(i + 1).padStart(width, '0')}.pdf`),
      )
      // Refuse rather than overwrite: a split that silently replaced earlier output would be
      // unrecoverable. The click is cheap to repeat in another folder.
      const clash = targets.find((t) => existsSync(t))
      if (clash) return { ok: false, error: `pdf: file already exists: ${clash}` }

      try {
        const parts = await splitPdfBytes(new Uint8Array(await readFile(path)), ranges)
        for (const [i, part] of parts.entries()) await atomicWriteFile(targets[i]!, part)
        return { ok: true, savedDir: dir, count: parts.length }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.combinePdfs,
    async (e, request: CombinePdfsRequest): Promise<CombinePdfsResult> => {
      const { bookmarkPerFile } = request ?? {}
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      const picked = await showOpenDialogWithMemory(dialog, win, {
        title: tm('dlgCombine'),
        filters: [{ name: tm('filterPdf'), extensions: ['pdf'] }],
        properties: ['openFile', 'multiSelections'],
      })
      const files = picked.filePaths
      if (picked.canceled || files.length === 0) return { ok: true, canceled: true }
      const saved = await showSaveDialogWithMemory(dialog, win, {
        title: tm('dlgCombine'),
        defaultPath: join(dirname(files[0]!), 'combined.pdf'),
        filters: [{ name: tm('filterPdf'), extensions: ['pdf'] }],
      })
      if (saved.canceled || !saved.filePath) return { ok: true, canceled: true }
      // Refuse rather than clobber an existing file, same rule as split
      if (files.includes(saved.filePath)) {
        return { ok: false, error: 'pdf: the output must not be one of the inputs' }
      }
      try {
        const sources = await Promise.all(files.map(async (f) => new Uint8Array(await readFile(f))))
        // Bookmark titles come from the file names, which is the only sensible label the picker gives us
        const titles = files.map((f) => basename(f, extname(f)))
        const merged = await combinePdfsBytes(sources, bookmarkPerFile ? titles : null)
        await atomicWriteFile(saved.filePath, merged)
        return { ok: true, savedPath: saved.filePath, fileCount: files.length }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.sanitizePdf,
    async (e, request: SanitizePdfRequest): Promise<SanitizeResult> => {
      const { path, sourceVersion, ...categories } = request ?? {}
      if (
        typeof path !== 'string' ||
        !allowedByWc.get(e.sender.id)?.has(path) ||
        !categories ||
        !Object.values(categories).some(Boolean)
      ) {
        return { ok: false, error: 'pdf: wrong sanitize request for this view' }
      }
      try {
        const sourceBytes = await readPdfSourceAtVersion(path, sourceVersion)
        const result = await sanitizePdfBytes(new Uint8Array(sourceBytes), categories)
        if (!result) return { ok: false, error: 'pdf: nothing selected to remove' }
        // In place on the granted path, atomically: the renderer reloads the document afterwards,
        // the same way an inserted merge does
        await assertPdfFileAtVersion(path, sourceVersion)
        await atomicWriteFile(path, result.bytes)
        return { ok: true, report: result.report }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.sanitizePreview,
    async (e, request: SanitizePreviewRequest): Promise<SanitizePreviewResult> => {
      // Read-only census on the granted path: shapes the dialog's badges, never writes
      const { path } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: wrong sanitize preview request for this view' }
      }
      try {
        const counts = await scanSanitizeCounts(new Uint8Array(await readFile(path)))
        return { ok: true, counts }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  const validCompressPresets = new Set(['lossless', 'balanced', 'smallest', 'custom'])

  ipcMain.handle(
    PDF_CHANNELS.compressPreview,
    async (e, request: CompressPreviewRequest): Promise<CompressPreviewResult> => {
      const { path, options } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      if (!options || !validCompressPresets.has(options.preset)) {
        return { ok: false, error: 'pdf: invalid compression preset' }
      }
      try {
        const sourceBytes = new Uint8Array(await readFile(path))
        const result = await compressPdfBytes(
          sourceBytes,
          options,
          createElectronImageRecompressor(),
        )
        const previewId = randomUUID()
        const optionsKey = JSON.stringify(resolveCompressOptions(options))
        compressPreviewsByWc.set(e.sender.id, {
          previewId,
          path,
          optionsKey,
          bytes: result.bytes,
          stats: result.stats,
        })
        return { ok: true, previewId, stats: result.stats }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.compressDiscardPreview,
    (e, request: CompressDiscardPreviewRequest): void => {
      const cached = compressPreviewsByWc.get(e.sender.id)
      if (cached && cached.previewId === request?.previewId) {
        compressPreviewsByWc.delete(e.sender.id)
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.compressSave,
    async (e, request: CompressSaveRequest): Promise<CompressSaveResult> => {
      const { path, sourceVersion, previewId, options, mode } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      if (!options || !validCompressPresets.has(options.preset)) {
        return { ok: false, error: 'pdf: invalid compression preset' }
      }
      if (mode !== 'save-as' && mode !== 'replace') {
        return { ok: false, error: 'pdf: invalid compression save mode' }
      }
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      try {
        if (mode === 'replace' && typeof sourceVersion !== 'string') {
          return { ok: false, error: PDF_SOURCE_VERSION_REQUIRED_ERROR }
        }
        const optionsKey = JSON.stringify(resolveCompressOptions(options))
        const cached = compressPreviewsByWc.get(e.sender.id)
        const canReuse =
          Boolean(previewId) &&
          cached?.previewId === previewId &&
          cached?.path === path &&
          cached?.optionsKey === optionsKey

        let bytes: Uint8Array
        let stats: CompressPdfStats
        if (canReuse && cached) {
          if (mode === 'replace') await assertPdfFileAtVersion(path, sourceVersion!)
          bytes = cached.bytes
          stats = cached.stats
        } else {
          const sourceBytes =
            mode === 'replace'
              ? await readPdfSourceAtVersion(path, sourceVersion!)
              : await readFile(path)
          const result = await compressPdfBytes(
            new Uint8Array(sourceBytes),
            options,
            createElectronImageRecompressor(),
          )
          bytes = result.bytes
          stats = result.stats
        }

        if (mode === 'save-as') {
          const defaultName = `${basename(path, extname(path))}-compressed.pdf`
          const saved = await showSaveDialogWithMemory(dialog, win, {
            title: tm('dlgCompress'),
            defaultPath: join(dirname(path), defaultName),
            filters: [{ name: tm('filterPdf'), extensions: ['pdf'] }],
          })
          if (saved.canceled || !saved.filePath) return { ok: true, canceled: true }
          await atomicWriteFile(saved.filePath, bytes)
          if (cached?.previewId === previewId) compressPreviewsByWc.delete(e.sender.id)
          return { ok: true, savedPath: saved.filePath, stats, replaced: false }
        }

        await assertPdfFileAtVersion(path, sourceVersion!)
        await atomicWriteFile(path, bytes)
        if (cached?.previewId === previewId) compressPreviewsByWc.delete(e.sender.id)
        return { ok: true, savedPath: path, stats, replaced: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(PDF_CHANNELS.ocrStatus, () => getOcrCapability())

  ipcMain.handle(PDF_CHANNELS.ocrRunLocal, (_e, request: OcrRunLocalRequest) =>
    runLocalOcr(request),
  )

  ipcMain.handle(
    PDF_CHANNELS.ocrEmbedText,
    async (e, request: OcrEmbedTextRequest): Promise<OcrEmbedTextResult> => {
      const { path, sourceVersion, pageIndex, lines, mode } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || !Array.isArray(lines)) {
        return { ok: false, error: 'pdf: invalid OCR text layer request' }
      }
      if (mode !== 'save-as' && mode !== 'replace') {
        return { ok: false, error: 'pdf: invalid OCR save mode' }
      }
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      try {
        if (mode === 'replace' && typeof sourceVersion !== 'string') {
          return { ok: false, error: PDF_SOURCE_VERSION_REQUIRED_ERROR }
        }
        const sourceBytes =
          mode === 'replace'
            ? await readPdfSourceAtVersion(path, sourceVersion!)
            : await readFile(path)
        const result = await embedOcrTextLayerBytes(new Uint8Array(sourceBytes), pageIndex, lines)
        if (mode === 'save-as') {
          const defaultName = `${basename(path, extname(path))}-ocr.pdf`
          const saved = await showSaveDialogWithMemory(dialog, win, {
            title: tm('dlgOcrSave'),
            defaultPath: join(dirname(path), defaultName),
            filters: [{ name: tm('filterPdf'), extensions: ['pdf'] }],
          })
          if (saved.canceled || !saved.filePath) return { ok: true, canceled: true }
          await atomicWriteFile(saved.filePath, result.bytes)
          return {
            ok: true,
            savedPath: saved.filePath,
            replaced: false,
            wordCount: result.wordCount,
          }
        }
        await assertPdfFileAtVersion(path, sourceVersion!)
        await atomicWriteFile(path, result.bytes)
        return { ok: true, savedPath: path, replaced: true, wordCount: result.wordCount }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.deleteAnnotations,
    async (e, request: DeleteAnnotationsRequest): Promise<DeleteAnnotationsResult> => {
      const { path, targets } = request ?? {}
      if (
        typeof path !== 'string' ||
        !allowedByWc.get(e.sender.id)?.has(path) ||
        !Array.isArray(targets) ||
        targets.some((t) => !t || typeof t.pageIndex !== 'number' || !Array.isArray(t.rect))
      ) {
        return { ok: false, error: 'pdf: wrong delete-annotations request for this view' }
      }
      try {
        // In place on the granted path; the renderer reloads the document afterwards, just
        // like sanitize does, so the panel refetches what the file now holds
        const sourceBytes = await readPdfSourceAtVersion(path, request.sourceVersion)
        const bytes = await deleteAnnotsBytes(new Uint8Array(sourceBytes), targets)
        await assertPdfFileAtVersion(path, request.sourceVersion)
        await atomicWriteFile(path, bytes)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  const isValidOutlineNodes = (items: unknown, depth = 0): boolean => {
    if (!Array.isArray(items) || depth > 32) return false
    return items.every(
      (n) =>
        Boolean(n) &&
        typeof n === 'object' &&
        typeof (n as { title?: unknown }).title === 'string' &&
        typeof (n as { pageIndex?: unknown }).pageIndex === 'number' &&
        Number.isInteger((n as { pageIndex: number }).pageIndex) &&
        ((n as { uri?: unknown }).uri === undefined ||
          typeof (n as { uri?: unknown }).uri === 'string') &&
        ((n as { children?: unknown }).children === undefined ||
          isValidOutlineNodes((n as { children?: unknown }).children, depth + 1)),
    )
  }

  ipcMain.handle(
    PDF_CHANNELS.setOutline,
    async (e, request: SetOutlineRequest): Promise<SetOutlineResult> => {
      const { path, nodes } = request ?? {}
      if (
        typeof path !== 'string' ||
        !allowedByWc.get(e.sender.id)?.has(path) ||
        !isValidOutlineNodes(nodes)
      ) {
        return { ok: false, error: 'pdf: wrong outline request for this view' }
      }
      try {
        const sourceBytes = await readPdfSourceAtVersion(path, request.sourceVersion)
        const pdfDoc = await PDFDocument.load(new Uint8Array(sourceBytes), {
          updateMetadata: false,
        })
        // An empty list clears the sidebar entirely, which is what deleting every bookmark wants
        applyOutline(pdfDoc, nodes)
        const bytes = await pdfDoc.save({ useObjectStreams: false })
        await assertPdfFileAtVersion(path, request.sourceVersion)
        await atomicWriteFile(path, bytes)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.a11yCheck,
    async (e, request: A11yCheckRequest): Promise<A11yCheckResult> => {
      const { path } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      try {
        // Read-only: the report never writes, so no flush and no atomic write here
        const report = await collectA11yReport(new Uint8Array(await readFile(path)))
        return { ok: true, report }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.a11yFix,
    async (e, request: A11yFixRequest): Promise<A11yFixResult> => {
      const { path, lang } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      // A tag, not free text: letters/digits/8-char subtags guarded to 32 chars overall
      if (typeof lang !== 'string' || !/^[A-Za-z]{2,3}([A-Za-z0-9-]{1,8}){0,3}$/.test(lang)) {
        return { ok: false, error: 'pdf: language tag to use for /Lang must look like en or zh-CN' }
      }
      try {
        // In place on the granted path; the renderer reloads and re-runs the report after it applies
        const sourceBytes = await readPdfSourceAtVersion(path, request.sourceVersion)
        const result = await fixA11yMetadataBytes(
          new Uint8Array(sourceBytes),
          // The file name is the honest default for a missing title, no extension
          path.replace(/^.*[/\\]/, '').replace(/\.pdf$/i, ''),
          lang,
        )
        // Nothing was missing: do not rewrite the file just to spin it
        if (result.fixed === 0) return { ok: true, fixed: 0 }
        await assertPdfFileAtVersion(path, request.sourceVersion)
        await atomicWriteFile(path, result.bytes)
        return { ok: true, fixed: result.fixed }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.exportEmbeddedImages,
    async (e, request: ExportEmbeddedImagesRequest): Promise<ExportEmbeddedImagesResult> => {
      const { path } = request ?? {}
      if (typeof path !== 'string' || !allowedByWc.get(e.sender.id)?.has(path)) {
        return { ok: false, error: 'pdf: path not granted to this view' }
      }
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      // Declared out here so the catch below can unwind them: files that landed before a
      // mid-write failure are removed instead of left half-exported
      const written: string[] = []
      try {
        const scan = await collectEmbeddedImages(new Uint8Array(await readFile(path)))
        if (scan.images.length === 0) {
          return {
            ok: false,
            error: `pdf: no exportable images (${scan.skipped} skipped as undecodable)`,
          }
        }
        const picked = await showOpenDialogWithMemory(dialog, win, {
          title: tm('dlgExportImages'),
          properties: ['openDirectory', 'createDirectory'],
        })
        const dir = picked.filePaths[0]
        if (picked.canceled || !dir) return { ok: true, canceled: true }

        const width = String(scan.images.length).length
        const targets = scan.images.map((image, i) =>
          join(dir, `img-${String(i + 1).padStart(width, '0')}-p${image.pages[0]}.${image.ext}`),
        )
        // Refuse rather than overwrite, the same rule as split: an existing img-01.jpg must not
        // be silently replaced by a different file's image
        const clash = targets.find((t) => existsSync(t))
        if (clash) return { ok: false, error: `pdf: file already exists: ${clash}` }

        for (const [i, image] of scan.images.entries()) {
          written.push(targets[i]!)
          await atomicWriteFile(targets[i]!, Buffer.from(image.data))
        }
        return {
          ok: true,
          savedDir: dir,
          count: scan.images.length,
          skipped: scan.skipped,
        }
      } catch (err) {
        for (const w of written) {
          try {
            await unlink(w)
          } catch {
            // Preserve the original error; cleanup is best effort
          }
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.exportText,
    async (e, request: ExportTextRequest): Promise<ExportTextResult> => {
      const { text, suggestedName } = request ?? {}
      // The text already lives in the view's search index and no source file is read, so there is
      // no path grant to check here — only that the payload is what we expect
      if (typeof text !== 'string' || text.trim().length === 0) {
        return { ok: false, error: 'pdf: no text to export' }
      }
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      const picked = await showSaveDialogWithMemory(dialog, win, {
        title: tm('dlgExportText'),
        defaultPath: String(suggestedName || 'document.txt'),
        filters: [{ name: tm('filterText'), extensions: ['txt'] }],
      })
      if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }
      try {
        await atomicWriteFile(picked.filePath, Buffer.from(text, 'utf8'))
        return { ok: true, savedPath: picked.filePath }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.beginExportImages,
    async (e, request: BeginExportImagesRequest): Promise<BeginExportImagesResult> => {
      const { pageNumbers, baseName } = request ?? {}
      if (
        !Array.isArray(pageNumbers) ||
        pageNumbers.length === 0 ||
        pageNumbers.some((n) => !Number.isSafeInteger(n) || n < 1)
      ) {
        return { ok: false, error: 'pdf: invalid PNG export pages' }
      }
      const safeBase = String(baseName || 'page').replace(/[/\\:*?"<>|]/g, '_')
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined
      const picked = await showOpenDialogWithMemory(dialog, win, {
        title: tm('dlgExportImages'),
        properties: ['openDirectory', 'createDirectory'],
      })
      const dir = picked.filePaths[0]
      if (picked.canceled || !dir) return { ok: true, canceled: true }
      const paths = pageNumbers.map((pageNumber) => join(dir, `${safeBase}-p${pageNumber}.png`))
      if (new Set(paths).size !== paths.length) {
        return { ok: false, error: 'pdf: duplicate PNG export page number' }
      }
      const clash = paths.find((path) => existsSync(path))
      if (clash) return { ok: false, error: `pdf: file already exists: ${clash}` }

      const exportId = randomUUID()
      const sessions = pngExportsByWc.get(e.sender.id) ?? new Map<string, PngExportSession>()
      sessions.set(exportId, { dir, paths, published: [], nextIndex: 0, closed: false })
      pngExportsByWc.set(e.sender.id, sessions)
      return { ok: true, exportId, savedDir: dir, count: paths.length }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.writeExportImage,
    async (e, request: WriteExportImageRequest): Promise<WriteExportImageResult> => {
      const { exportId, index, image } = request ?? {}
      const session = getPngExport(e.sender.id, exportId)
      if (typeof exportId !== 'string' || !session) {
        return { ok: false, error: 'pdf: PNG export session not found for this view' }
      }
      if (
        session.closed ||
        session.pendingWrite ||
        index !== session.nextIndex ||
        typeof image !== 'string'
      ) {
        await abortPngExport(e.sender.id, exportId, session)
        return { ok: false, error: 'pdf: invalid PNG export page' }
      }
      const path = session.paths[index]!
      const publishing = publishPngNoClobber(session, path, Buffer.from(image, 'base64'))
      session.pendingWrite = publishing
      try {
        await publishing
      } catch (err) {
        session.pendingWrite = undefined
        await abortPngExport(e.sender.id, exportId, session)
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      session.pendingWrite = undefined
      if (session.closed || getPngExport(e.sender.id, exportId) !== session) {
        await removePngExport(session)
        return { ok: false, error: 'pdf: PNG export session ended' }
      }
      session.nextIndex++
      return { ok: true }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.finishExportImages,
    async (e, request: FinishExportImagesRequest): Promise<FinishExportImagesResult> => {
      const { exportId } = request ?? {}
      const session = getPngExport(e.sender.id, exportId)
      if (typeof exportId !== 'string' || !session) {
        return { ok: false, error: 'pdf: PNG export session not found for this view' }
      }
      if (session.nextIndex !== session.paths.length) {
        await abortPngExport(e.sender.id, exportId, session)
        return { ok: false, error: 'pdf: PNG export is incomplete' }
      }
      forgetPngExport(e.sender.id, exportId)
      return { ok: true, savedDir: session.dir, count: session.paths.length }
    },
  )

  ipcMain.handle(
    PDF_CHANNELS.cancelExportImages,
    async (e, request: CancelExportImagesRequest): Promise<CancelExportImagesResult> => {
      const { exportId } = request ?? {}
      const session = getPngExport(e.sender.id, exportId)
      if (typeof exportId !== 'string' || !session) return { ok: true }
      await abortPngExport(e.sender.id, exportId, session)
      return { ok: true }
    },
  )
  ipcMain.on(PDF_CHANNELS.dirtyChanged, (e, dirty: unknown) => {
    readyByWc.add(e.sender.id)
    if (dirty === true) dirtyByWc.add(e.sender.id)
    else dirtyByWc.delete(e.sender.id)
  })

  ipcMain.on(PDF_CHANNELS.closeSaveResult, (e, ok: unknown) => {
    const waiter = closeSaveWaiters.get(e.sender.id)
    closeSaveWaiters.delete(e.sender.id)
    waiter?.(ok === true)
  })

  ipcMain.on(PDF_CHANNELS.closePromptReady, (e) => {
    const waiter = closePromptWaiters.get(e.sender.id)
    closePromptWaiters.delete(e.sender.id)
    waiter?.(true)
  })

  // Language channel shared with markdown and other modules (all use 'app:get-language'
  // for the same value); registering twice would throw a duplicate-handler error.
  try {
    ipcMain.handle(PDF_CHANNELS.getLanguage, () => getUiLang())
  } catch {
    /* already registered by another module */
  }
}

function grantAndTrack(wc: WebContents, openPath?: string | null): void {
  const wcId = wc.id
  if (openPath && existsSync(openPath)) {
    openPathByWc.set(wcId, openPath)
    allowedByWc.set(wcId, new Set([openPath]))
  }
  wc.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
    if (isMainFrame) readyByWc.delete(wcId)
  })
  // External links inside the PDF (Link annots with target=_blank) go to the system browser
  wc.setWindowOpenHandler(({ url }) => {
    const target = safeExternalUrl(url)
    if (target) void shell.openExternal(target)
    return { action: 'deny' }
  })
  wc.once('destroyed', () => {
    openPathByWc.delete(wcId)
    allowedByWc.delete(wcId)
    dirtyByWc.delete(wcId)
    readyByWc.delete(wcId)
    closeWatch(wcId)
    const pngExports = pngExportsByWc.get(wcId)
    pngExportsByWc.delete(wcId)
    if (pngExports) for (const session of pngExports.values()) void removePngExport(session)
    compressPreviewsByWc.delete(wcId)
    closeSaveWaiters.get(wcId)?.(false)
    closeSaveWaiters.delete(wcId)
    closePromptWaiters.get(wcId)?.(false)
    closePromptWaiters.delete(wcId)
  })
}

export function createPdfView(openPath?: string | null, freshChat = false): WebContentsView {
  registerPdfIpc()
  const view = new WebContentsView({
    webPreferences: {
      preload: runtime.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // parity with docs/sheets: AI streaming and canvas work must not be
      // throttled when the tab is briefly occluded
      backgroundThrottling: false,
    },
  })
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#0d0f13' : '#f3f4f6')
  grantAndTrack(view.webContents, openPath)
  if (runtime.rendererUrl) {
    try {
      const url = new URL(runtime.rendererUrl)
      if (freshChat) url.searchParams.set('freshChat', '1')
      void view.webContents.loadURL(url.toString())
    } catch {
      void view.webContents.loadURL(runtime.rendererUrl)
    }
  } else if (runtime.rendererFile) {
    void view.webContents.loadFile(
      runtime.rendererFile,
      freshChat ? { query: { freshChat: '1' } } : {},
    )
  }
  return view
}

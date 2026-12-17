// An image viewer panel (`pane_kind: "image"`), no PTY. The bytes come from
// the guarded `fs_read_image` command and are shown through a blob: URL
// (CSP `img-src blob:`), revoked whenever the image changes or the panel
// closes. An SVG shows through <img>, which runs no script.
import { iconSvg } from "../ui/icons";
import { errorKind, fsApi } from "../ipc/bridge";
import { t } from "../i18n/i18n";
import type { Pane } from "../layout/Pane";
import type { Uuid } from "../types";
import { fileName } from "../editor/editorModel";
import { describeFsError } from "../files/FilesPane";
import { imageBlobType } from "../files/fileOpenTarget";
import { BlobUrlHolder } from "./blobUrl";

export interface ImagePaneOptions {
  id: Uuid;
  filePath: string;
  title?: string | null;
  onFocus?: () => void;
  /// The panel now shows another file (viewer reuse); the host persists it.
  onPathChange?: (path: string) => void;
  /// The file is too large or not a picture ymux shows: the host opens it in
  /// the OS default app, as a double-click on a binary file always did.
  onUnsupported?: (path: string) => void;
}

export class ImagePane implements Pane {
  readonly id: Uuid;
  readonly element: HTMLElement;
  private readonly img = document.createElement("img");
  private readonly note = document.createElement("div");
  private readonly nameEl = document.createElement("span");
  private readonly fitBtn = document.createElement("button");
  private readonly reloadBtn = document.createElement("button");
  private readonly blob = new BlobUrlHolder();
  private path: string;
  private fit = true;
  private seq = 0;
  private disposed = false;

  constructor(private readonly opts: ImagePaneOptions) {
    this.id = opts.id;
    this.path = opts.filePath;
    this.element = document.createElement("div");
    this.element.className = "pane image-pane";
    this.element.dataset.paneId = this.id;
    this.element.tabIndex = 0;

    const bar = document.createElement("div");
    bar.className = "image-pane__bar";
    this.nameEl.className = "image-pane__name";
    for (const b of [this.fitBtn, this.reloadBtn]) {
      b.type = "button";
      b.className = "image-pane__btn";
    }
    this.fitBtn.addEventListener("click", () => {
      this.fit = !this.fit;
      this.paint();
    });
    this.reloadBtn.addEventListener("click", () => void this.load());
    this.reloadBtn.innerHTML = iconSvg("refresh", 14);
    bar.append(this.nameEl, this.fitBtn, this.reloadBtn);

    const stage = document.createElement("div");
    stage.className = "image-pane__stage";
    this.img.className = "image-pane__img";
    this.img.alt = "";
    this.img.draggable = false;
    this.img.hidden = true;
    this.note.className = "image-pane__note";
    stage.append(this.img, this.note);

    this.element.append(bar, stage);
    this.element.addEventListener("focusin", () => this.opts.onFocus?.());
    this.element.addEventListener("pointerdown", () => this.opts.onFocus?.());
    this.paint();
  }

  /// The file this panel shows.
  currentPath(): string {
    return this.path;
  }

  private paint(): void {
    this.element.classList.toggle("image-pane--fit", this.fit);
    this.nameEl.textContent = this.opts.title || (this.path ? fileName(this.path) : t("image.title"));
    this.nameEl.title = this.path;
    const label = this.fit ? t("image.actual") : t("image.fit");
    if (this.fit) this.fitBtn.textContent = "1:1";
    else this.fitBtn.innerHTML = iconSvg("expand", 14);
    this.fitBtn.title = label;
    this.fitBtn.setAttribute("aria-label", label);
    this.reloadBtn.title = t("image.reload");
    this.reloadBtn.setAttribute("aria-label", t("image.reload"));
  }

  private show(message: string): void {
    this.img.hidden = true;
    this.img.removeAttribute("src");
    this.blob.clear();
    this.note.textContent = message;
    this.note.hidden = message === "";
  }

  /// (Re)read the file. A slower earlier read never overwrites a newer one.
  async load(): Promise<void> {
    const mine = ++this.seq;
    if (!this.path) {
      this.show(t("image.empty"));
      return;
    }
    try {
      const bytes = await fsApi.readImage(this.path);
      if (this.disposed || mine !== this.seq) return;
      const url = this.blob.set(bytes, imageBlobType(this.path));
      if (!url) return;
      this.img.src = url;
      this.img.hidden = false;
      this.note.hidden = true;
    } catch (e) {
      if (this.disposed || mine !== this.seq) return;
      const kind = errorKind(e);
      if (kind === "too_large" || kind === "not_image") {
        this.show(t("image.unsupported"));
        this.opts.onUnsupported?.(this.path);
      } else {
        this.show(`${t("image.failed")} ${describeFsError(e)}`);
      }
    }
  }

  /// Viewer reuse: show another file in this panel.
  async openFile(path: string): Promise<void> {
    this.path = path;
    this.opts.onPathChange?.(path);
    this.paint();
    await this.load();
  }

  focus(): void {
    this.element.focus({ preventScroll: true });
  }

  scheduleFit(): void {}

  async spawn(): Promise<void> {
    await this.load();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.seq++;
    this.img.removeAttribute("src");
    this.blob.dispose();
    this.element.remove();
  }
}

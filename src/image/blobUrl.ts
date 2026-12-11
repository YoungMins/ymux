// One blob: URL at a time. Setting a new one or disposing revokes the old
// one, so reloading an image or closing its panel never leaks the bytes.

export interface BlobApi {
  create(blob: Blob): string;
  revoke(url: string): void;
}

const realApi: BlobApi = {
  create: (b) => URL.createObjectURL(b),
  revoke: (u) => URL.revokeObjectURL(u),
};

export class BlobUrlHolder {
  private url: string | null = null;
  private disposed = false;

  constructor(private readonly api: BlobApi = realApi) {}

  /// Make a URL for `bytes`, revoking the previous one. After `dispose` it
  /// returns null and creates nothing.
  set(bytes: Uint8Array, type: string): string | null {
    if (this.disposed) return null;
    this.clear();
    const blob = new Blob([bytes as BlobPart], type ? { type } : undefined);
    this.url = this.api.create(blob);
    return this.url;
  }

  current(): string | null {
    return this.url;
  }

  clear(): void {
    if (this.url !== null) {
      this.api.revoke(this.url);
      this.url = null;
    }
  }

  dispose(): void {
    this.clear();
    this.disposed = true;
  }
}

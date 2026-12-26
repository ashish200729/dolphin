import type { AttachmentApi } from '@/lib/attachments/api';
import type { PictureSource } from '@/lib/attachments/pictures';

/** An `img` cannot say who is asking, so each picture is loaded once and then shown from memory. */
export class Pictures {
  private readonly kept = new Map<string, PictureSource>();
  private readonly loading = new Map<string, Promise<PictureSource>>();
  private readonly api: AttachmentApi;

  constructor(api: AttachmentApi, _userId: string) {
    this.api = api;
  }

  keep = (id: string, uri: string): void => {
    this.kept.set(id, { uri });
  };

  known(id: string): PictureSource | undefined {
    return this.kept.get(id);
  }

  async load(id: string): Promise<PictureSource> {
    const known = this.kept.get(id);
    if (known) return known;
    const loading =
      this.loading.get(id) ??
      this.api
        .download(id)
        .then((blob) => {
          const source = { uri: URL.createObjectURL(blob) };
          this.kept.set(id, source);
          return source;
        })
        .finally(() => this.loading.delete(id));
    this.loading.set(id, loading);
    return loading;
  }
}

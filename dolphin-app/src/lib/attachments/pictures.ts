import { apiBaseUrl } from '@/lib/api';
import type { AttachmentApi } from '@/lib/attachments/api';
import { requireSupabaseClient } from '@/lib/supabase';

export interface PictureSource {
  uri: string;
  headers?: Record<string, string>;
}

/** Where the pictures of one user's chat are. The system loads them, and keeps them for the next time. */
export class Pictures {
  private readonly kept = new Map<string, PictureSource>();
  private readonly userId: string;

  constructor(_api: AttachmentApi, userId: string) {
    this.userId = userId;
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
    const { data } = await requireSupabaseClient().auth.getSession();
    if (data.session?.user.id !== this.userId) throw new Error('Someone else is signed in');
    // Not kept, because the token is only good for an hour.
    return {
      uri: `${apiBaseUrl}/chat/attachments/${id}`,
      headers: { Authorization: `Bearer ${data.session.access_token}` },
    };
  }
}

import { apiBaseUrl } from '@/lib/api';
import { requireSupabaseClient } from '@/lib/supabase';

/** Asks our server as this user. What it says went wrong is for the user to read. */
export async function authorizedJson<T>(
  userId: string,
  path: string,
  init: { method?: string; body?: object } = {},
): Promise<T> {
  if (!apiBaseUrl) {
    throw new Error('Missing API URL configuration. Set EXPO_PUBLIC_API_URL in dolphin-app/.env.');
  }
  const { auth } = requireSupabaseClient();
  const { data } = await auth.getSession();
  if (data.session?.user.id !== userId) {
    throw new Error('You are signed out. Sign in again to continue.');
  }

  const doFetch = (token: string) =>
    fetch(`${apiBaseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    });

  let response = await doFetch(data.session.access_token);
  if (response.status === 401) {
    const refreshed = await auth.refreshSession();
    if (!refreshed.data.session || refreshed.data.session.user.id !== userId) {
      throw new Error('Your session expired. Sign in again.');
    }
    response = await doFetch(refreshed.data.session.access_token);
  }

  if (!response.ok) {
    throw new Error(messageIn(await response.text().catch(() => '')) ?? `Request failed (${response.status})`);
  }

  return (await response.json()) as T;
}

function messageIn(body: string): string | null {
  try {
    const { message } = JSON.parse(body) as { message?: unknown };
    return typeof message === 'string' ? message : null;
  } catch {
    return body || null;
  }
}

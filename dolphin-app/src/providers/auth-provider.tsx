import type { Session, User } from '@supabase/supabase-js';
import * as WebBrowser from 'expo-web-browser';
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { syncUserProfile } from '@/lib/api';
import {
  attempt,
  type AuthActionResult,
  EMAIL_TAKEN_MESSAGE,
  emailCooldownMessage,
} from '@/lib/auth-errors';
import { authRedirectUrl, completeAuthRedirect } from '@/lib/auth-redirect';
import type { Message } from '@/lib/message';
import { stopPushNotifications } from '@/lib/notifications';
import {
  authStorage,
  isGoogleSignInEnabled,
  isSupabaseConfigured,
  requireSupabaseClient,
  supabase,
  supabaseConfigError,
} from '@/lib/supabase';

WebBrowser.maybeCompleteAuthSession();

interface AuthContextValue {
  session: Session | null;
  user: User | null;
  isLoading: boolean;
  needsNewPassword: boolean;
  isConfigured: boolean;
  configError: Message | null;
  signInWithEmail: (email: string, password: string) => Promise<AuthActionResult>;
  signUpWithEmail: (email: string, password: string) => Promise<AuthActionResult>;
  signInWithGoogle: () => Promise<AuthActionResult>;
  requestPasswordReset: (email: string) => Promise<AuthActionResult>;
  updatePassword: (password: string) => Promise<AuthActionResult>;
  signOut: () => Promise<AuthActionResult>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const REPEAT_SIGN_UP_GAP_MS = 10_000;
const RESET_COOLDOWN_MS = 60_000;
const NEEDS_NEW_PASSWORD_KEY = 'dolphin-needs-new-password';

function isRepeatSignUp(user: User): boolean {
  const sentAt = Date.parse(user.confirmation_sent_at ?? user.created_at);
  return sentAt - Date.parse(user.created_at) > REPEAT_SIGN_UP_GAP_MS;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [needsNewPassword, setNeedsNewPassword] = useState(false);
  const [isLoading, setIsLoading] = useState<boolean>(isSupabaseConfigured);
  const syncedUserIdRef = useRef<string | null>(null);
  const lastResetRef = useRef({ email: '', sentAt: 0 });

  useEffect(() => {
    const userId = session?.user?.id ?? null;
    const accessToken = session?.access_token ?? null;

    if (!userId || !accessToken) {
      syncedUserIdRef.current = null;
      return;
    }

    if (syncedUserIdRef.current === userId) {
      return;
    }

    let cancelled = false;

    syncUserProfile(accessToken)
      .then(() => {
        if (!cancelled) {
          syncedUserIdRef.current = userId;
        }
      })
      .catch((error) => {
        if (!cancelled) {
          console.warn(
            '[Auth] Could not sync user profile with backend:',
            error instanceof Error ? error.message : error,
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [session?.user?.id, session?.access_token]);

  useEffect(() => {
    if (!supabase) {
      return;
    }

    const client = supabase;
    let isMounted = true;

    Promise.all([client.auth.getSession(), authStorage.getItem(NEEDS_NEW_PASSWORD_KEY)])
      .then(([{ data }, needsNewPasswordFlag]) => {
        if (isMounted) {
          if (data.session && needsNewPasswordFlag) {
            setNeedsNewPassword(true);
          }
          setSession(data.session ?? null);
          setIsLoading(false);
        }
      })
      .catch(() => {
        if (isMounted) {
          setSession(null);
          setIsLoading(false);
        }
      });

    const {
      data: { subscription },
    } = client.auth.onAuthStateChange((event, nextSession) => {
      if (isMounted) {
        if (event === 'PASSWORD_RECOVERY') {
          setNeedsNewPassword(true);
          authStorage.setItem(NEEDS_NEW_PASSWORD_KEY, 'true').catch(() => {});
        } else if (event === 'USER_UPDATED' || event === 'SIGNED_OUT') {
          setNeedsNewPassword(false);
          authStorage.removeItem(NEEDS_NEW_PASSWORD_KEY).catch(() => {});
        }
        setSession(nextSession);
      }
    });

    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        client.auth.startAutoRefresh();
      } else {
        client.auth.stopAutoRefresh();
      }
    });

    return () => {
      isMounted = false;
      subscription.unsubscribe();
      appStateSubscription.remove();
    };
  }, []);

  function signInWithEmail(email: string, password: string) {
    return attempt(async () => {
      const { auth } = requireSupabaseClient();
      const { error } = await auth.signInWithPassword({ email, password });

      if (error?.code === 'email_not_confirmed') {
        const { error: resendError } = await auth.resend({
          type: 'signup',
          email,
          options: { emailRedirectTo: authRedirectUrl },
        });
        return {
          error: {
            title: 'Confirm your email first',
            advice: resendError
              ? 'Open the link we sent to your inbox.'
              : `We sent a new link to ${email}.`,
          },
        };
      }

      if (error) throw error;
      return { error: null };
    });
  }

  function signUpWithEmail(email: string, password: string) {
    return attempt(async () => {
      const { data, error } = await requireSupabaseClient().auth.signUp({
        email,
        password,
        options: { emailRedirectTo: authRedirectUrl },
      });

      if (error) throw error;
      if (data.session || !data.user) {
        return { error: null };
      }
      if (data.user.identities?.length === 0) {
        return { error: EMAIL_TAKEN_MESSAGE };
      }
      return {
        error: null,
        notice: isRepeatSignUp(data.user)
          ? {
              title: 'You already signed up with this email',
              advice: `Your first password still applies. We sent a new link to ${email}.`,
            }
          : { title: 'Account created', advice: `Open the link we sent to ${email} to confirm it.` },
      };
    });
  }

  function signInWithGoogle() {
    return attempt(async () => {
      const { auth } = requireSupabaseClient();
      if (!(await isGoogleSignInEnabled())) {
        return {
          error: { title: 'Google sign-in is not set up yet', advice: 'Use your email instead.' },
        };
      }

      const { data, error } = await auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: authRedirectUrl, skipBrowserRedirect: true },
      });
      if (error) throw error;

      const result = await WebBrowser.openAuthSessionAsync(data.url, authRedirectUrl);

      if (result.type === 'cancel' || result.type === 'dismiss') {
        return { error: null };
      }
      if (result.type !== 'success') {
        return { error: { title: 'Google sign-in did not finish', advice: 'Try again.' } };
      }
      return completeAuthRedirect(result.url);
    });
  }

  function requestPasswordReset(email: string) {
    return attempt(async () => {
      const { email: lastEmail, sentAt } = lastResetRef.current;
      const waitMs = sentAt + RESET_COOLDOWN_MS - Date.now();
      if (email === lastEmail && waitMs > 0) {
        return { error: emailCooldownMessage(Math.ceil(waitMs / 1000)) };
      }

      const { error } = await requireSupabaseClient().auth.resetPasswordForEmail(email, {
        redirectTo: authRedirectUrl,
      });
      if (error) throw error;
      lastResetRef.current = { email, sentAt: Date.now() };
      return {
        error: null,
        notice: { title: 'Check your inbox', advice: `If ${email} has an account, we sent it a link.` },
      };
    });
  }

  function updatePassword(password: string) {
    return attempt(async () => {
      const { error } = await requireSupabaseClient().auth.updateUser({ password });
      if (error) throw error;
      return { error: null };
    });
  }

  function signOut() {
    return attempt(async () => {
      await stopPushNotifications();
      const { error } = await requireSupabaseClient().auth.signOut({ scope: 'local' });
      if (error) throw error;
      return { error: null };
    });
  }

  return (
    <AuthContext.Provider
      value={{
        session,
        user: session?.user ?? null,
        isLoading,
        needsNewPassword,
        isConfigured: isSupabaseConfigured,
        configError: supabaseConfigError,
        signInWithEmail,
        signUpWithEmail,
        signInWithGoogle,
        requestPasswordReset,
        updatePassword,
        signOut,
      }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider.');
  }
  return context;
}

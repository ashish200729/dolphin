import Constants from 'expo-constants';
import * as Device from 'expo-device';
import {
  AndroidImportance,
  getExpoPushTokenAsync,
  getPermissionsAsync,
  requestPermissionsAsync,
  setNotificationChannelAsync,
  setNotificationHandler,
} from 'expo-notifications';
import { Platform } from 'react-native';

import { registerPushToken, unregisterPushToken } from '@/lib/memory/api';

/** Longer than this nobody waits to sign out. */
const LONGEST_SIGN_OUT_MS = 3_000;
/** What the server knows this device by, since the app was opened. */
let registered: { userId: string; token: string } | null = null;

if (Platform.OS === 'android' || Platform.OS === 'ios') {
  setNotificationHandler({
    handleNotification: async () => ({
      shouldPlaySound: true,
      shouldSetBadge: false,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });
}

/**
 * Registers this physical Android/iOS device for Expo push notifications and saves the token
 * on the backend. Safe no-op on web, simulators, or when EAS projectId is not yet configured.
 */
export async function syncPushNotifications(userId: string): Promise<string | null> {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') {
    return null;
  }
  if (!Device.isDevice) {
    return null;
  }

  try {
    if (Platform.OS === 'android') {
      await setNotificationChannelAsync('reminders', {
        name: 'Reminders & Tasks',
        importance: AndroidImportance.HIGH,
      });
    }

    const { status: existingStatus } = await getPermissionsAsync();
    let finalStatus = existingStatus;
    if (existingStatus !== 'granted') {
      const { status } = await requestPermissionsAsync();
      finalStatus = status;
    }
    if (finalStatus !== 'granted') {
      return null;
    }

    const projectId =
      Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
    if (!projectId) {
      // EAS project ID is configured by the user when setting up push credentials.
      return null;
    }

    const token = (await getExpoPushTokenAsync({ projectId })).data;
    await registerPushToken(userId, token, Platform.OS);
    registered = { userId, token };
    return token;
  } catch (error) {
    console.warn(
      '[Notifications] Could not register push token:',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/** Call it before the user signs out, or their reminders go on coming to this device. */
export async function stopPushNotifications(): Promise<void> {
  if (!registered) return;
  const { userId, token } = registered;
  registered = null;
  await Promise.race([
    unregisterPushToken(userId, token).catch((error) => {
      console.warn(
        '[Notifications] Could not remove push token:',
        error instanceof Error ? error.message : error,
      );
    }),
    new Promise((resolve) => setTimeout(resolve, LONGEST_SIGN_OUT_MS)),
  ]);
}

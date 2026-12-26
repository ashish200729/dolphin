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

import { registerDeviceToken } from '@/lib/connectors/api';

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
    await registerDeviceToken(userId, token, Platform.OS);
    return token;
  } catch (error) {
    console.warn(
      '[Notifications] Could not register push token:',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

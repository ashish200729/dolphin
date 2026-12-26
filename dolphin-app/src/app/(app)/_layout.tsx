import { useEffect } from 'react';
import { Tabs } from 'expo-router/js-tabs';

import { DropZone } from '@/components/shell/drop-zone';
import { Shell } from '@/components/shell/shell';
import { TabNews } from '@/components/shell/tab-news';
import { syncPushNotifications } from '@/lib/notifications';
import { useAuth } from '@/providers/auth-provider';
import { AttachmentsProvider } from '@/providers/attachments-provider';
import { CallProvider } from '@/providers/call-provider';
import { ChatProvider } from '@/providers/chat-provider';

/** The screens stay in place while another one shows, so the chat keeps its position and draft. */
export default function AppLayout() {
  const { user } = useAuth();
  const userId = user?.id;

  useEffect(() => {
    if (!userId) return;
    void syncPushNotifications(userId);
  }, [userId]);

  if (!user) return null;

  // Another user gets another chat, with nothing left over from the last one.
  return (
    <ChatProvider key={user.id} userId={user.id}>
      <CallProvider userId={user.id}>
        <AttachmentsProvider userId={user.id}>
          <TabNews />
          <Shell>
            <Tabs screenOptions={{ headerShown: false }} tabBar={() => null}>
              <Tabs.Screen name="chat" />
              <Tabs.Screen name="tasks" />
              <Tabs.Screen name="memory" />
              <Tabs.Screen name="connections" />
              <Tabs.Screen name="approvals" />
              <Tabs.Screen name="settings" />
            </Tabs>
          </Shell>
          <DropZone />
        </AttachmentsProvider>
      </CallProvider>
    </ChatProvider>
  );
}

import type { IconName } from '@/components/ui/icon-paths';

export interface Section {
  href: '/chat' | '/tasks' | '/memory' | '/connections' | '/approvals' | '/settings';
  label: string;
  icon: IconName;
}

export const SECTIONS: Section[] = [
  { href: '/chat', label: 'Chat', icon: 'chat' },
  { href: '/tasks', label: 'Tasks', icon: 'tasks' },
  { href: '/memory', label: 'Memory', icon: 'bookmark' },
  { href: '/connections', label: 'Connections', icon: 'plug' },
  { href: '/approvals', label: 'Approvals', icon: 'check' },
  { href: '/settings', label: 'Settings', icon: 'sliders' },
];

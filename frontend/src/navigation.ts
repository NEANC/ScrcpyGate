import {
  BellRing,
  Bot,
  LayoutDashboard,
  MonitorCog,
  ScrollText,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Users,
} from '@lucide/vue';
import { t } from './app';

// Preserve the gateway's route names, including bookmarks and management deep links.
export const navigation = [
  { path: '/admin', view: 'admin/Dashboard', title: () => t('仪表盘', 'Overview'), icon: LayoutDashboard },
  { path: '/devices', view: 'resources/Devices', title: () => t('设备管理', 'Devices'), icon: Smartphone },
  { path: '/users', view: 'resources/Users', title: () => t('用户与权限', 'Users & permissions'), icon: Users },
  { path: '/mirror-admin', view: 'settings/MirrorAdmin', title: () => t('投屏管理', 'Workbench'), icon: MonitorCog },
  { path: '/alas', view: 'resources/Alas', title: () => t('ALAS 管理', 'ALAS'), icon: Bot },
  { path: '/quality', view: 'settings/Quality', title: () => t('画质与传输', 'Video & transport'), icon: SlidersHorizontal },
  { path: '/security', view: 'admin/Security', title: () => t('安全机制', 'Security'), icon: ShieldCheck },
  { path: '/logs', view: 'admin/Logs', title: () => t('日志审计', 'Logs & audit'), icon: ScrollText },
  { path: '/push', view: 'admin/Push', title: () => t('通知推送', 'Notifications'), icon: BellRing },
  { path: '/site', view: 'settings/Site', title: () => t('站点设置', 'Site settings'), icon: Settings2 },
];
export const login = location.pathname === '/login' || location.pathname === '/auth/oidc/callback';
export const admin = navigation.find((x) => x.path === location.pathname);

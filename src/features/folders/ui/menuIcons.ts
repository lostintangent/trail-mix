import {
  FolderPen,
  FolderPlus,
  FolderX,
  LogIn,
  MailMinus,
  Settings2,
  type LucideIcon,
} from 'lucide-react';
import type { Command, MenuIconName } from '../../commands/index.ts';

/**
 * The icons commands only menus draw, by the names they give. They load with the menus, apart from
 * the first screen. A name with no icon here, or an icon with no name, fails the type check.
 */
const MENU_ICONS = {
  folderPen: FolderPen,
  folderPlus: FolderPlus,
  folderX: FolderX,
  logIn: LogIn,
  mailMinus: MailMinus,
  settings: Settings2,
} as const satisfies Record<MenuIconName, LucideIcon>;

/** The icon a menu draws for a command: its own, or the one it names. */
export function menuIconOf({ icon, menuIcon }: Command): LucideIcon | undefined {
  return icon ?? (menuIcon && MENU_ICONS[menuIcon]);
}

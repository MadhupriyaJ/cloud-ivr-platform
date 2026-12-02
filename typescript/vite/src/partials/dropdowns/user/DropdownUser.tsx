import { ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import clsx from 'clsx';
import { useAuthContext } from '@/auth';
import { useSettings } from '@/providers/SettingsProvider';
import { KeenIcon } from '@/components';
import { MenuItem, MenuLink, MenuSub, MenuTitle, MenuSeparator, MenuIcon } from '@/components/menu';

/** Initials of the signed-in staff member, in place of a photo. */
const UserInitials = ({ className }: { className?: string }) => {
  const { currentUser } = useAuthContext();
  const source = (currentUser?.name || currentUser?.email || '?').trim();
  const initials =
    source
      .split(/[\s@._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]!.toUpperCase())
      .join('') || '?';
  return (
    <span
      className={clsx(
        'rounded-full border-2 border-success bg-primary-light text-primary text-sm font-semibold flex items-center justify-center shrink-0',
        className
      )}
    >
      {initials}
    </span>
  );
};

const DropdownUser = () => {
  const { settings, storeSettings } = useSettings();
  const { logout, currentUser, hasPermission } = useAuthContext();

  const handleThemeMode = (event: ChangeEvent<HTMLInputElement>) => {
    storeSettings({ themeMode: event.target.checked ? 'dark' : 'light' });
  };

  return (
    <MenuSub className="menu-default light:border-gray-300 w-[220px] md:w-[260px]" rootClassName="p-0">
      <div className="flex items-center justify-between px-5 py-1.5 gap-1.5">
        <div className="flex items-center gap-2 min-w-0">
          <UserInitials className="size-9" />
          <div className="flex flex-col gap-1.5 min-w-0">
            <Link to="/account" className="text-sm text-gray-800 hover:text-primary font-semibold leading-none truncate">
              {currentUser?.name ?? 'Signed out'}
            </Link>
            <span className="text-xs text-gray-600 font-medium leading-none truncate">{currentUser?.email ?? ''}</span>
          </div>
        </div>
        {currentUser?.role && (
          <span className="badge badge-xs badge-primary badge-outline shrink-0">{currentUser.role.replace(/_/g, ' ')}</span>
        )}
      </div>

      <MenuSeparator />
      <div className="flex flex-col">
        <MenuItem>
          <MenuLink path="/account">
            <MenuIcon>
              <KeenIcon icon="profile-circle" />
            </MenuIcon>
            <MenuTitle>My account</MenuTitle>
          </MenuLink>
        </MenuItem>
        {hasPermission('users:read') && (
          <MenuItem>
            <MenuLink path="/ivr/users">
              <MenuIcon>
                <KeenIcon icon="users" />
              </MenuIcon>
              <MenuTitle>Users &amp; roles</MenuTitle>
            </MenuLink>
          </MenuItem>
        )}
      </div>
      <MenuSeparator />

      <div className="flex flex-col">
        <div className="menu-item mb-0.5">
          <div className="menu-link">
            <span className="menu-icon">
              <KeenIcon icon="moon" />
            </span>
            <span className="menu-title">Dark mode</span>
            <label className="switch switch-sm">
              <input name="theme" type="checkbox" checked={settings.themeMode === 'dark'} onChange={handleThemeMode} value="1" />
            </label>
          </div>
        </div>

        <div className="menu-item px-4 py-1.5">
          <a
            onClick={() => void logout().then(() => window.location.assign('/auth/login'))}
            className="btn btn-sm btn-light justify-center"
          >
            Sign out
          </a>
        </div>
      </div>
    </MenuSub>
  );
};

export { DropdownUser, UserInitials };

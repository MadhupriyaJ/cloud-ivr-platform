import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { KeenIcon } from '@/components/keenicons';
import { Menu, MenuItem, MenuToggle } from '@/components';
import { DropdownUser, UserInitials } from '@/partials/dropdowns/user';
import { useLanguage } from '@/i18n';
import { useAuthContext } from '@/auth';
import { fetchEscalationStats } from '@/pages/ivr/api';

const STATS_REFRESH_MS = 30_000;

/** Callers waiting for a person, refreshed every 30 seconds (null while unknown). */
const useWaitingCallers = (enabled: boolean) => {
  const [waiting, setWaiting] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const load = () =>
      fetchEscalationStats()
        .then((stats) => active && setWaiting(stats.queued))
        .catch(() => active && setWaiting(null));
    void load();
    const timer = setInterval(load, STATS_REFRESH_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [enabled]);
  return waiting;
};

const iconButton =
  'btn btn-icon btn-icon-lg relative size-9 rounded-full hover:bg-primary-light hover:text-primary text-gray-500';

/** Header actions: test the IVR, callers waiting for staff, and the signed-in user. */
const HeaderTopbar = () => {
  const { isRTL } = useLanguage();
  const { hasPermission, currentUser } = useAuthContext();
  const itemUserRef = useRef<any>(null);
  const canTest = hasPermission('ivr_test:use');
  const canSeeQueue = hasPermission('escalations:read');
  const waiting = useWaitingCallers(canSeeQueue);

  return (
    <div className="flex items-center gap-2 lg:gap-3.5">
      {/* Which organisation this session works in: domain staff see only that domain. */}
      <span
        className="badge badge-sm badge-outline hidden md:inline-flex max-w-[260px] truncate"
        title={currentUser?.domain ? `${currentUser.domain.organizationName} (${currentUser.domain.displayName})` : 'Super admin: all domains'}
      >
        {currentUser?.domain ? currentUser.domain.organizationName : 'All domains'}
      </span>
      {canTest && (
        <Link to="/ivr/test" className="btn btn-sm btn-primary hidden sm:inline-flex">
          <KeenIcon icon="phone" />
          Test IVR
        </Link>
      )}

      {canSeeQueue && (
        <Link
          to="/ivr/escalation-console"
          className={iconButton}
          title={waiting ? `${waiting} caller${waiting === 1 ? '' : 's'} waiting for staff` : 'Escalation console'}
          aria-label="Callers waiting for staff"
        >
          <KeenIcon icon="support" />
          {Boolean(waiting) && (
            <span className="absolute -top-0.5 -end-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-danger text-white text-2xs font-semibold flex items-center justify-center">
              {waiting! > 99 ? '99+' : waiting}
            </span>
          )}
        </Link>
      )}

      <Menu>
        <MenuItem
          ref={itemUserRef}
          toggle="dropdown"
          trigger="click"
          dropdownProps={{
            placement: isRTL() ? 'bottom-start' : 'bottom-end',
            modifiers: [
              {
                name: 'offset',
                options: {
                  offset: isRTL() ? [-20, 10] : [20, 10] // [skid, distance]
                }
              }
            ]
          }}
        >
          <MenuToggle className="btn btn-icon rounded-full">
            <UserInitials className="size-9" />
          </MenuToggle>
          {DropdownUser()}
        </MenuItem>
      </Menu>
    </div>
  );
};

export { HeaderTopbar };

import { Link } from 'react-router-dom';
import { KeenIcon } from '@/components';
import { toAbsoluteUrl } from '@/utils';
import { useAuthContext } from '@/auth';

type Module = { title: string; text: string; path: string; icon: string; permission: string };

/** The places staff go most, in the order a working day uses them. */
const MODULES: Module[] = [
  {
    title: 'IVR Test',
    text: 'Call the AI assistant from the browser: book, reschedule or cancel as a patient would.',
    path: '/ivr/test',
    icon: 'phone',
    permission: 'ivr_test:use'
  },
  {
    title: 'Hospital Workspace',
    text: 'Doctors, schedules, patients and the appointments the IVR booked.',
    path: '/ivr/hospital',
    icon: 'calendar-tick',
    permission: 'doctors:read'
  },
  {
    title: 'Banking Workspace',
    text: 'Customers, card blocks and the service requests callers raised on the IVR.',
    path: '/ivr/banking',
    icon: 'bank',
    permission: 'bank_customers:read'
  },
  {
    title: 'Escalation Console',
    text: 'Callers who asked for a person, waiting for an agent to pick up.',
    path: '/ivr/escalation-console',
    icon: 'support',
    permission: 'escalations:read'
  },
  {
    title: 'Conversations',
    text: 'Every call: what the patient said, what the IVR did, and the outcome.',
    path: '/ivr/conversations',
    icon: 'messages',
    permission: 'conversations:read'
  },
  {
    title: 'Call Recordings',
    text: 'Listen back to calls for quality checks and disputes.',
    path: '/ivr/recordings',
    icon: 'speaker',
    permission: 'recordings:read'
  },
  {
    title: 'Reminders',
    text: 'Appointment reminders and confirmations sent to patients, and their delivery.',
    path: '/ivr/notifications',
    icon: 'notification-on',
    permission: 'notifications:read'
  },
  {
    title: 'IVR Setup',
    text: 'Greeting, languages, intents, rules and the assistant’s prompts.',
    path: '/domains',
    icon: 'setting-2',
    permission: 'ivr_config:read'
  },
  {
    title: 'Overview',
    text: 'Calls, bookings and escalations at a glance.',
    path: '/ivr/overview',
    icon: 'chart-line-up-2',
    permission: 'dashboard:read'
  }
];

const IvrEntryPage = () => {
  const { hasPermission, currentUser } = useAuthContext();
  const modules = MODULES.filter((item) => hasPermission(item.permission));
  const firstName = (currentUser?.name || '').trim().split(/\s+/)[0];
  // Domain staff see their own organisation; the super admin runs the whole platform.
  const organisation = currentUser?.domain?.organizationName;

  return (
    <div className="relative w-screen min-h-[100dvh] overflow-hidden bg-gray-950">
      <div className="fixed inset-0 bg-[radial-gradient(ellipse_at_top_left,rgba(27,132,255,0.35),transparent_55%),radial-gradient(ellipse_at_bottom_right,rgba(23,198,83,0.18),transparent_50%)]" />

      <div className="relative z-10 flex min-h-[100dvh] w-screen items-center">
        <div className="container-fluid w-full px-5 py-16 sm:px-8 lg:px-14 xl:px-20">
          <img src={toAbsoluteUrl('/media/app/default-logo-dark.svg')} className="h-[28px] max-w-none mb-10" alt="Cloud IVR" />

          <div className="max-w-3xl">
            <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/10 px-4 py-2 text-xs font-semibold uppercase tracking-[0.24em] text-white/80">
              <KeenIcon icon="call" className="text-sm" />
              {organisation ? `${organisation} · ${currentUser?.domain?.displayName}` : 'Platform administration · all domains'}
            </div>

            <h1 className="text-4xl font-semibold leading-tight text-white md:text-5xl">
              {firstName ? `Welcome, ${firstName}.` : 'Welcome.'}{' '}
              {organisation ? `${organisation}’s phone line, answered by AI.` : 'Every domain’s phone line, answered by AI.'}
            </h1>

            <p className="mt-6 max-w-2xl text-base leading-7 text-gray-300 md:text-lg">
              {currentUser?.domain?.industry === 'banking'
                ? 'Customers call, the assistant verifies them, tells them their balance and recent transactions, blocks lost cards and raises service requests, and passes the call to your staff when it should.'
                : currentUser?.domain?.industry === 'healthcare'
                  ? 'Patients call, the assistant identifies them by mobile number, books, reschedules or cancels appointments, and passes the call to your staff when it should.'
                  : 'Each domain (a hospital, a bank, ...) gets its own voice assistant, tools and staff. Its staff see only their own domain; you see all of them.'}
            </p>

            <div className="mt-8 flex flex-wrap gap-3">
              {hasPermission('ivr_test:use') && (
                <Link to="/ivr/test" className="btn btn-primary btn-lg">
                  <KeenIcon icon="phone" className="me-2" />
                  Test the IVR
                </Link>
              )}
              {hasPermission('dashboard:read') && (
                <Link to="/ivr/overview" className="btn btn-lg btn-outline border-white/30 text-white hover:bg-white/10">
                  <KeenIcon icon="chart-line-up-2" className="me-2" />
                  Open overview
                </Link>
              )}
            </div>
          </div>

          <div className="mt-12 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {modules.map((item) => (
              <Link
                key={item.path}
                to={item.path}
                className="group rounded-2xl border border-white/10 bg-white/5 p-5 transition hover:border-primary/60 hover:bg-white/10"
              >
                <div className="flex items-center gap-3">
                  <span className="flex size-9 items-center justify-center rounded-xl bg-primary/20 text-primary">
                    <KeenIcon icon={item.icon} className="text-lg" />
                  </span>
                  <span className="text-lg font-semibold text-white">{item.title}</span>
                </div>
                <p className="mt-3 text-sm leading-6 text-gray-400 group-hover:text-gray-300">{item.text}</p>
              </Link>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

export { IvrEntryPage };

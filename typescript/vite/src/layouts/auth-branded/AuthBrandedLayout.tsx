import { Link, Outlet } from 'react-router-dom';
import { Fragment } from 'react';
import { toAbsoluteUrl } from '@/utils';
import useBodyClasses from '@/hooks/useBodyClasses';
import { AuthBrandedLayoutProvider } from './AuthBrandedLayoutProvider';

const Layout = () => {
  // Applying body classes to manage the background color in dark mode
  useBodyClasses('dark:bg-coal-500');

  return (
    <Fragment>
      <style>
        {`
          .branded-bg {
            background-image: url('${toAbsoluteUrl('/media/images/2600x1600/1.png')}');
          }
          .dark .branded-bg {
            background-image: url('${toAbsoluteUrl('/media/images/2600x1600/1-dark.png')}');
          }
        `}
      </style>

      <div className="grid lg:grid-cols-2 grow">
        <div className="flex justify-center items-center p-8 lg:p-10 order-2 lg:order-1">
          <Outlet />
        </div>

        <div className="lg:rounded-xl lg:border lg:border-gray-200 lg:m-5 order-1 lg:order-2 bg-top xxl:bg-center xl:bg-cover bg-no-repeat branded-bg">
          <div className="flex flex-col p-8 lg:p-16 gap-4">
            <Link to="/">
              <img
                src={toAbsoluteUrl('/media/app/default-logo.svg')}
                className="h-[28px] max-w-none dark:hidden"
                alt="Cloud IVR"
              />
              <img
                src={toAbsoluteUrl('/media/app/default-logo-dark.svg')}
                className="h-[28px] max-w-none hidden dark:block"
                alt="Cloud IVR"
              />
            </Link>

            <div className="flex flex-col gap-3">
              <h3 className="text-2xl font-semibold text-gray-900">Cloud IVR staff portal</h3>
              <div className="text-base font-medium text-gray-600">
                One AI voice IVR for every organisation you serve:
                <br /> hospitals book&nbsp;
                <span className="text-gray-900 font-semibold">appointments</span>, banks answer
                <br /> balance and card calls, and callers reach your staff when needed.
              </div>
              <ul className="flex flex-col gap-2 text-sm text-gray-700 mt-2">
                <li className="flex items-center gap-2">
                  <span className="size-1.5 rounded-full bg-primary" /> Test the IVR from the browser
                </li>
                <li className="flex items-center gap-2">
                  <span className="size-1.5 rounded-full bg-primary" /> Each organisation sees only its own calls and data
                </li>
                <li className="flex items-center gap-2">
                  <span className="size-1.5 rounded-full bg-primary" /> Review conversations, recordings and reminders
                </li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    </Fragment>
  );
};

// AuthBrandedLayout component that wraps the Layout component with AuthBrandedLayoutProvider
const AuthBrandedLayout = () => (
  <AuthBrandedLayoutProvider>
    <Layout />
  </AuthBrandedLayoutProvider>
);

export { AuthBrandedLayout };

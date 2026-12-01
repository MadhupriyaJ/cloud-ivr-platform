import { Link } from 'react-router-dom';

/** Self sign-up is disabled: staff accounts are created by an administrator (Users & Roles). */
const Signup = () => (
  <div className="card max-w-[370px] w-full">
    <div className="card-body flex flex-col gap-5 p-10 text-center">
      <h3 className="text-lg font-semibold text-gray-900">Accounts are created by your administrator</h3>
      <p className="text-sm text-gray-600">Ask a Hospital Admin to add you. You will receive a one-time link to set your password.</p>
      <Link to="/auth/login" className="btn btn-primary justify-center">
        Back to sign in
      </Link>
    </div>
  </div>
);

export { Signup };

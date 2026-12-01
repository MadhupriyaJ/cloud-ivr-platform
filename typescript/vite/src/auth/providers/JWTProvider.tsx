import {
  createContext,
  type Dispatch,
  type PropsWithChildren,
  type SetStateAction,
  useCallback,
  useEffect,
  useState
} from 'react';
import * as session from '../session';
import type { StaffUser } from '../session';

/**
 * Staff authentication against the IVR backend (/api/auth). Replaces the
 * template's demo JWT provider; see auth/session.ts for token handling.
 */
interface AuthContextProps {
  loading: boolean;
  setLoading: Dispatch<SetStateAction<boolean>>;
  /** True while a staff session exists. */
  auth: boolean;
  currentUser: StaffUser | null;
  login: (email: string, password: string) => Promise<StaffUser>;
  logout: () => Promise<void>;
  /** Restore the session from the refresh cookie (page load / navigation). */
  verify: () => Promise<void>;
  hasPermission: (...permissions: string[]) => boolean;
  requestPasswordResetLink: (email: string) => Promise<void>;
  /** Set a new password with a reset-link token. */
  changePassword: (email: string, token: string, password: string, passwordConfirmation: string) => Promise<void>;
  /** Signed-in user changes their own password. */
  changeOwnPassword: (currentPassword: string, newPassword: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextProps | null>(null);

const AuthProvider = ({ children }: PropsWithChildren) => {
  const [loading, setLoading] = useState(true);
  const [currentUser, setCurrentUser] = useState<StaffUser | null>(session.getCurrentUser());

  useEffect(() => session.onSessionChange(setCurrentUser), []);

  const verify = useCallback(async () => {
    // A live in-memory token is enough; otherwise try the refresh cookie once.
    if (!session.getAccessToken()) await session.refreshSession();
  }, []);

  const changePassword = async (_email: string, token: string, password: string, passwordConfirmation: string) => {
    if (password !== passwordConfirmation) throw new Error('Passwords do not match.');
    await session.resetPassword(token, password);
  };

  return (
    <AuthContext.Provider
      value={{
        loading,
        setLoading,
        auth: Boolean(currentUser),
        currentUser,
        login: session.login,
        logout: session.logout,
        verify,
        hasPermission: (...permissions) => {
          const granted = new Set(currentUser?.permissions ?? []);
          return permissions.every((permission) => granted.has(permission));
        },
        requestPasswordResetLink: session.requestPasswordReset,
        changePassword,
        changeOwnPassword: session.changePassword
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export { AuthContext, AuthProvider };

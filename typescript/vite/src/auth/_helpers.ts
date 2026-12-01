import { getAccessToken } from './session';

/**
 * Axios is still used by a few template components; send the in-memory
 * staff access token with it too. Tokens are no longer kept in localStorage.
 */
export function setupAxios(axios: any) {
  axios.defaults.headers.Accept = 'application/json';
  axios.interceptors.request.use(
    (config: { headers: Record<string, string> }) => {
      const token = getAccessToken();
      if (token) config.headers.Authorization = `Bearer ${token}`;
      return config;
    },
    async (err: any) => await Promise.reject(err)
  );
}

/** Remove the template's old localStorage token, if a previous build left one. */
export function removeLegacyStoredAuth(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (/-auth-v/.test(key)) localStorage.removeItem(key);
    }
  } catch {
    // storage unavailable
  }
}

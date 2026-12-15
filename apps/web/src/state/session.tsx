import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, type ReactNode } from 'react';
import type { MeResponse, SessionUser } from '@aiw/contracts';
import { api, ApiError, setCsrfToken } from '../lib/api';

export type SessionStatus = 'loading' | 'authenticated' | 'anonymous';

export interface SessionValue {
  user: SessionUser | null;
  csrfToken: string | null;
  status: SessionStatus;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionValue>({
  user: null,
  csrfToken: null,
  status: 'loading',
  refresh: async () => undefined,
  signOut: async () => undefined
});

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();

  const query = useQuery<MeResponse | null>({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api.get<MeResponse>('/me');
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    retry: false,
    staleTime: 60_000
  });

  useEffect(() => {
    setCsrfToken(query.data?.csrfToken ?? null);
  }, [query.data]);

  useEffect(() => {
    const onUnauthorized = () => {
      queryClient.removeQueries({ predicate: q => q.queryKey[0] !== 'me' && q.queryKey[0] !== 'auth-status' });
      queryClient.setQueryData(['me'], null);
      setCsrfToken(null);
    };
    window.addEventListener('aiw:unauthorized', onUnauthorized);
    return () => window.removeEventListener('aiw:unauthorized', onUnauthorized);
  }, [queryClient]);

  const value: SessionValue = {
    user: query.data?.user ?? null,
    csrfToken: query.data?.csrfToken ?? null,
    status: query.isPending ? 'loading' : query.data ? 'authenticated' : 'anonymous',
    refresh: async () => {
      const { data } = await query.refetch({ throwOnError: true });
      setCsrfToken(data?.csrfToken ?? null);
    },
    signOut: async () => {
      await api.post('/auth/logout');
      await queryClient.cancelQueries();
      queryClient.removeQueries({ predicate: q => q.queryKey[0] !== 'me' });
      queryClient.setQueryData(['me'], null);
      setCsrfToken(null);
    }
  };

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  return useContext(SessionContext);
}

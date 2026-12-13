import { QueryClient } from '@tanstack/vue-query';

// Console data is authoritative on the server, so stale-while-revalidate with a
// short window keeps the UI responsive without serving stale permissions.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: (failureCount, error: unknown) => {
        const status = typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as { status: unknown }).status)
          : 0;
        if (status >= 400 && status < 500) return false;
        return failureCount < 2;
      },
    },
  },
});

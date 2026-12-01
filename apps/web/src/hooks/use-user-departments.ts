'use client';

import type { UserDepartmentItem } from '@repo/dto';
import { useCallback, useEffect, useRef, useState } from 'react';
import { keepAsking } from '@/lib/api/retry';
import { getUserDepartments } from '@/lib/api/user';

interface UseUserDepartmentsOptions {
  autoFetch?: boolean;
}

interface UseUserDepartmentsReturn {
  departments: UserDepartmentItem[];
  /** True until the list has loaded, or failed in a way that will not pass. */
  isLoading: boolean;
  /**
   * Why the list could not be loaded. While it is still loading, the last
   * failure of a load that is being tried again.
   */
  error: Error | null;
  refetch: () => Promise<void>;
}

/**
 * The departments the signed-in user is in. A load that fails in a way that
 * can pass is tried again with the shared retry rule until it answers, so an
 * empty list always means the user is in none.
 */
export function useUserDepartments(
  options: UseUserDepartmentsOptions = {},
): UseUserDepartmentsReturn {
  const { autoFetch = true } = options;
  const [departments, setDepartments] = useState<UserDepartmentItem[]>([]);
  const [isLoading, setIsLoading] = useState(autoFetch);
  const [error, setError] = useState<Error | null>(null);
  /** Moves on with every load and on unmount, so that only the newest one reports. */
  const loads = useRef(0);

  const fetchDepartments = useCallback(async () => {
    loads.current += 1;
    const load = loads.current;
    const isCurrent = () => load === loads.current;

    setIsLoading(true);
    setError(null);
    try {
      const result = await keepAsking(getUserDepartments, isCurrent, (cause) =>
        setError(asError(cause)),
      );
      if (!isCurrent()) return;
      setDepartments(result.departments);
      setError(null);
    } catch (cause) {
      if (!isCurrent()) return;
      setError(asError(cause));
    } finally {
      if (isCurrent()) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (autoFetch) {
      void fetchDepartments();
    }
    return () => {
      loads.current += 1;
    };
  }, [autoFetch, fetchDepartments]);

  return {
    departments,
    isLoading,
    error,
    refetch: fetchDepartments,
  };
}

function asError(cause: unknown): Error {
  return cause instanceof Error
    ? cause
    : new Error('Failed to fetch departments');
}

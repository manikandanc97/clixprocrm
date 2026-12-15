"use client";

/**
 * ProtectedRoute
 *
 * Guards dashboard pages. Three phases:
 * 1. isInitializing — show loading screen (auth not yet hydrated from localStorage)
 * 2. !isAuthenticated — redirect to /login
 * 3. Route not in access.routes — redirect to /unauthorized
 *
 * Critical: NEVER redirect during "initializing" phase. The auth state hasn't
 * been read from localStorage yet. Any redirect here would cause the
 * "refresh → back to login" bug.
 */

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "./auth-provider";
import { isRouteAllowed } from "@/shared/lib/auth/rbac";
import AuthLoadingScreen from "./auth-loading-screen";

type ProtectedRouteProps = {
  children: React.ReactNode;
};

export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { isAuthenticated, isInitializing, initError, access, user } = useAuth();
  
  useEffect(() => {
    // Do NOT redirect during initialization or when an initError recovery screen is active.
    // Redirecting to /login while Supabase cookies are still valid would cause proxy.ts to
    // bounce back to /dashboard in an infinite loop.
    if (isInitializing || initError) return;

    if (!isAuthenticated) {
      if (typeof window !== "undefined") {
        window.location.href = "/login";
      } else {
        router.replace("/login");
      }
      return;
    }

    if (
      user?.isSuperAdmin === true ||
      user?.role?.toUpperCase() === "SUPER_ADMIN" ||
      user?.role?.toUpperCase() === "SUPER ADMIN"
    ) {
      router.replace("/super-admin");
      return;
    }

    if (!isRouteAllowed(pathname, access.routes)) {
      router.replace("/unauthorized");
    }
  }, [access.routes, initError, isAuthenticated, isInitializing, pathname, router, user]);

  // Show branded loading/recovery screen while auth is being hydrated, errored, transitioning, or unauthenticated redirecting.
  // This prevents blank states, redirect loops, and premature rendering of protected content.
  if (
    isInitializing ||
    initError ||
    (isAuthenticated && !user) ||
    !isAuthenticated ||
    user?.isSuperAdmin === true ||
    user?.role?.toUpperCase() === "SUPER_ADMIN" ||
    user?.role?.toUpperCase() === "SUPER ADMIN"
  ) {
    return <AuthLoadingScreen />;
  }

  // Route not allowed — render loading screen while redirect happens
  if (!isRouteAllowed(pathname, access.routes)) {
    return <AuthLoadingScreen />;
  }

  return <>{children}</>;
}

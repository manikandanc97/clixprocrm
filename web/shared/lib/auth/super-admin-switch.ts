import type { QueryClient } from "@tanstack/react-query";
import {
  clearActiveTenantContext,
  setActiveTenantContext,
  type OwnCompanyWorkspaceInfo,
} from "./tenant-context";
import { useCRMStore } from "@/shared/store/useCRMStore";

export type OwnCompanySwitchResult =
  | { ok: true; tenantId: string; companyName: string }
  | {
      ok: false;
      reason:
        | "LOADING"
        | "PROFILE_ERROR"
        | "STALE_PROFILE"
        | "NOT_CONFIGURED"
        | "SUSPENDED";
      title: string;
      message: string;
    };

export function switchToOwnCompanyCrm(params: {
  ownCompanyWorkspace?: OwnCompanyWorkspaceInfo | null;
  isLoading?: boolean;
  profileError?: string | null;
  isSuperAdmin?: boolean;
  queryClient: QueryClient;
  navigate: (href: string) => void;
}): OwnCompanySwitchResult {
  const {
    ownCompanyWorkspace,
    isLoading,
    profileError,
    isSuperAdmin,
    queryClient,
    navigate,
  } = params;

  if (isLoading) {
    return {
      ok: false,
      reason: "LOADING",
      title: "Loading Workspace Profile",
      message:
        "Your Super Admin workspace profile is still loading. Please wait a moment and try again.",
    };
  }

  if (profileError) {
    return {
      ok: false,
      reason: "PROFILE_ERROR",
      title: "Unable to Load Workspace Profile",
      message: profileError,
    };
  }

  if (isSuperAdmin && ownCompanyWorkspace === undefined) {
    return {
      ok: false,
      reason: "STALE_PROFILE",
      title: "Workspace Profile Refresh Required",
      message:
        "Your session profile is missing own-company workspace metadata. Refresh your profile and try again.",
    };
  }

  if (!ownCompanyWorkspace) {
    return {
      ok: false,
      reason: "NOT_CONFIGURED",
      title: "Own-Company CRM Setup Required",
      message:
        "No authorized own-company CRM workspace is configured for your Super Admin account. Provision or restore your own-company membership before accessing Tenant CRM.",
    };
  }

  if (ownCompanyWorkspace.status === "SUSPENDED") {
    return {
      ok: false,
      reason: "SUSPENDED",
      title: "Own-Company Workspace Suspended",
      message:
        "Your own-company CRM workspace is currently suspended. Reactivate it in Organizations or contact platform support.",
    };
  }

  void queryClient.cancelQueries();
  setActiveTenantContext({
    id: ownCompanyWorkspace.tenantId,
    name: ownCompanyWorkspace.companyName,
  });
  queryClient.clear();
  useCRMStore.getState().reset();
  navigate("/dashboard");

  return {
    ok: true,
    tenantId: ownCompanyWorkspace.tenantId,
    companyName: ownCompanyWorkspace.companyName,
  };
}

export function returnToSuperAdmin(params: {
  queryClient: QueryClient;
  navigate: (href: string) => void;
}): void {
  const { queryClient, navigate } = params;
  void queryClient.cancelQueries();
  clearActiveTenantContext();
  queryClient.clear();
  useCRMStore.getState().reset();
  navigate("/super-admin");
}

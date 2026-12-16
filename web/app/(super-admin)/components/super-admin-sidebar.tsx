"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import {
  Shield,
  Crown,
  LogOut,
  ArrowLeftRight,
  AlertTriangle,
} from "lucide-react";
import { motion } from "framer-motion";
import { useAuth } from "@/features/auth/components/auth-provider";
import {
  switchToOwnCompanyCrm,
  type OwnCompanySwitchResult,
} from "@/shared/lib/auth/super-admin-switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui/dialog";
import { Button } from "@/shared/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/shared/ui/tooltip";
import { BaseSidebar } from "@/shared/components/sidebar/BaseSidebar";
import { useSuperAdminNavigation } from "@/shared/hooks/use-super-admin-navigation";

export function SuperAdminSidebar() {
  const { user, logout, loading, isInitializing, initError, refreshUser } = useAuth();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [collapsed, setCollapsed] = useState(false);
  const [isSwitching, setIsSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<Extract<OwnCompanySwitchResult, { ok: false }> | null>(null);
  const { groups: navGroups } = useSuperAdminNavigation();
  const isProfileLoading = loading || isInitializing;

  const handleSwitchToTenantCrm = async () => {
    if (isSwitching) return;
    const result = switchToOwnCompanyCrm({
      ownCompanyWorkspace: user?.ownCompanyWorkspace,
      isLoading: isProfileLoading,
      profileError: initError,
      isSuperAdmin: user?.isSuperAdmin,
      queryClient,
      navigate: (href) => router.push(href),
    });
    if (!result.ok) {
      if (result.reason === "STALE_PROFILE") {
        setIsSwitching(true);
        try {
          const refreshed = await refreshUser();
          const retried = switchToOwnCompanyCrm({
            ownCompanyWorkspace: refreshed?.ownCompanyWorkspace,
            isLoading: false,
            profileError: initError,
            isSuperAdmin: refreshed?.isSuperAdmin ?? user?.isSuperAdmin,
            queryClient,
            navigate: (href) => router.push(href),
          });
          if (!retried.ok) {
            setSwitchError(retried);
          }
        } finally {
          setIsSwitching(false);
        }
        return;
      }
      setSwitchError(result);
    }
  };

  const toggleSidebar = () => setCollapsed((prev) => !prev);

  const superAdminFooter = (
    <div className="space-y-2">
      <button
        type="button"
        disabled={isSwitching}
        onClick={() => void handleSwitchToTenantCrm()}
        className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-semibold text-sidebar-foreground/70 hover:text-sidebar-foreground bg-sidebar-accent/30 hover:bg-sidebar-accent/60 transition-all cursor-pointer disabled:opacity-60"
      >
        <ArrowLeftRight className="w-3.5 h-3.5 text-primary shrink-0" />
        <span className="truncate">{isSwitching ? "Switching..." : "Switch to Tenant CRM"}</span>
      </button>

      <div className="flex items-center gap-2.5 p-2 rounded-xl bg-background/50">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground font-bold text-xs shadow-sm">
          {user?.name?.charAt(0) || "S"}
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-xs font-bold text-sidebar-foreground truncate">
            {user?.name || "Super Admin"}
          </p>
          <div className="flex items-center gap-1">
            <Shield className="h-3 w-3 text-primary shrink-0" />
            <span className="text-[10px] font-semibold text-primary truncate">
              Platform Root
            </span>
          </div>
        </div>
        <button
          onClick={() => logout()}
          className="p-1.5 rounded-lg text-sidebar-foreground/50 hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
          title="Sign Out"
        >
          <LogOut className="h-4 w-4" />
        </button>
      </div>
    </div>
  );

  const collapsedSuperAdminFooter = (
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            onClick={() => logout()}
            className="flex flex-col items-center justify-center w-full py-2 px-1 rounded-xl text-sidebar-foreground/60 hover:text-destructive hover:bg-destructive/10 transition-all cursor-pointer"
          >
            <LogOut className="w-5 h-5 shrink-0" />
            <span className="text-[10px] leading-tight mt-1 text-center font-medium">Out</span>
          </button>
        </TooltipTrigger>
        <TooltipContent
          side="right"
          sideOffset={14}
          className="rounded-lg text-xs font-medium z-50 shadow-xl"
        >
          Sign Out
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );

  return (
    <>
      {/* Layout Spacer for main content column */}
      <motion.div
        initial={false}
        animate={{ width: collapsed ? 86 : 270 }}
        transition={{ duration: 0.25, ease: [0.4, 0, 0.2, 1] }}
        className="hidden md:block shrink-0 h-full"
      />

      <BaseSidebar
        groups={navGroups}
        header={{
          title: "ClixProPlatform",
          badge: {
            text: "Super Admin",
            icon: Crown,
          },
          collapsedTag: "ROOT",
        }}
        footer={superAdminFooter}
        collapsedFooter={collapsedSuperAdminFooter}
        isCollapsed={collapsed}
        onToggleCollapse={toggleSidebar}
        variant="primary"
        activeLayoutIdPrefix="superAdmin"
      />

      <Dialog open={!!switchError} onOpenChange={(open) => !open && setSwitchError(null)}>
        <DialogContent className="sm:max-w-md rounded-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-amber-500 shrink-0" />
              <span>{switchError?.title}</span>
            </DialogTitle>
            <DialogDescription>{switchError?.message}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSwitchError(null)}>
              Close
            </Button>
            {switchError?.reason === "PROFILE_ERROR" || switchError?.reason === "STALE_PROFILE" ? (
              <Button
                onClick={async () => {
                  const reason = switchError?.reason;
                  setSwitchError(null);
                  const refreshed = await refreshUser();
                  if (reason === "STALE_PROFILE" && refreshed) {
                    const retried = switchToOwnCompanyCrm({
                      ownCompanyWorkspace: refreshed.ownCompanyWorkspace,
                      isLoading: false,
                      profileError: null,
                      isSuperAdmin: refreshed.isSuperAdmin,
                      queryClient,
                      navigate: (href) => router.push(href),
                    });
                    if (!retried.ok) {
                      setSwitchError(retried);
                    }
                  }
                }}
              >
                Refresh Profile
              </Button>
            ) : switchError?.reason !== "LOADING" ? (
              <Button
                onClick={() => {
                  setSwitchError(null);
                  router.push("/super-admin/organizations");
                }}
              >
                Go to Organizations
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

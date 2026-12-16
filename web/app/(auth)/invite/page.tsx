"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  Building2,
  CheckCircle2,
  Loader2,
  AlertCircle,
  LogOut,
  ShieldCheck,
  Briefcase,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  acceptInvitation,
  fetchPendingInvitations,
  logoutUser,
  previewInvitationByToken,
  signInWithGoogle,
  type PendingInvitationSummary,
} from "@/shared/lib/api/auth";
import { getApiErrorMessage } from "@/shared/lib/api/error";
import { useAuth } from "@/features/auth/components/auth-provider";
import { Button } from "@/shared/ui/button";
import { toast } from "sonner";

export default function InviteAcceptPage() {
  const router = useRouter();
  const { refreshUser } = useAuth();

  const [token] = useState<string>(() =>
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("token") || ""
      : ""
  );
  const [sessionEmail, setSessionEmail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invitations, setInvitations] = useState<PendingInvitationSummary[]>([]);

  useEffect(() => {
    let cancelled = false;

    async function loadInvitationContext(inviteToken: string) {
      try {
        const supabase = createClient();
        const {
          data: { session },
        } = await supabase.auth.getSession();

        if (!session?.user) {
          if (!cancelled) {
            setSessionEmail(null);
            setLoading(false);
          }
          return;
        }

        if (!cancelled) {
          setSessionEmail(session.user.email || null);
        }

        if (inviteToken) {
          const preview = await previewInvitationByToken(inviteToken);
          if (!cancelled) setInvitations([preview]);
        } else {
          const pending = await fetchPendingInvitations();
          if (!cancelled) setInvitations(pending);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setError(
            getApiErrorMessage(err, "Unable to load invitation details."),
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void loadInvitationContext(token);

    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleGoogleContinue = async () => {
    try {
      setGoogleLoading(true);
      setError(null);
      const nextUrl = token ? `/invite?token=${encodeURIComponent(token)}` : "/invite";
      await signInWithGoogle({ next: nextUrl });
    } catch (err: unknown) {
      setGoogleLoading(false);
      setError(getApiErrorMessage(err, "Failed to start Google sign-in."));
    }
  };

  const handleSwitchAccount = async () => {
    await logoutUser();
    const nextUrl = token ? `/invite?token=${encodeURIComponent(token)}` : "/invite";
    await signInWithGoogle({ next: nextUrl });
  };

  const handleAccept = async (inv: PendingInvitationSummary) => {
    try {
      setAccepting(true);
      setError(null);

      await acceptInvitation({
        token: token || undefined,
        invitationId: !token ? inv.id : undefined,
      });

      toast.success(`Joined ${inv.companyName || "workspace"} successfully!`);
      await refreshUser();
      router.replace("/dashboard");
    } catch (err: unknown) {
      const msg = getApiErrorMessage(err, "Unable to accept invitation.");
      setError(msg);
      toast.error(msg);
    } finally {
      setAccepting(false);
    }
  };

  if (loading) {
    return (
      <div className="py-10 flex flex-col items-center justify-center gap-3 text-center">
        <Loader2 className="h-7 w-7 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Verifying your invitation…</p>
      </div>
    );
  }

  if (!sessionEmail) {
    return (
      <>
        <div className="auth-card-header">
          <h2 className="auth-card-title">Accept Your Invitation</h2>
          <p className="auth-card-subtitle">
            Sign in with your invited Google account to join your company workspace.
          </p>
        </div>

        <div className="space-y-4">
          {error && (
            <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive flex items-start gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <Button
            type="button"
            variant="outline"
            disabled={googleLoading}
            onClick={handleGoogleContinue}
            className="w-full h-12 rounded-xl flex items-center justify-center gap-3 font-medium border-border bg-background hover:bg-muted/40 shadow-sm"
          >
            {googleLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ShieldCheck className="h-4 w-4 text-primary" />
            )}
            <span className="text-sm font-semibold">Continue with Google</span>
          </Button>
        </div>
      </>
    );
  }

  const primaryInvite = invitations[0];
  const emailMismatch = primaryInvite && primaryInvite.emailMatches === false;

  return (
    <>
      <div className="auth-card-header">
        <h2 className="auth-card-title">Workspace Invitation</h2>
        <p className="auth-card-subtitle">
          Signed in as <span className="font-medium text-foreground">{sessionEmail}</span>
        </p>
      </div>

      <div className="space-y-4">
        {error && (
          <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive flex items-start gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {emailMismatch && primaryInvite && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs space-y-3">
            <p className="font-medium text-foreground">
              This invitation was sent to <span className="font-semibold">{primaryInvite.email}</span>,
              but you are signed in as <span className="font-semibold">{sessionEmail}</span>.
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleSwitchAccount}
              className="w-full rounded-lg gap-2"
            >
              <LogOut className="h-3.5 w-3.5" />
              Switch Google Account
            </Button>
          </div>
        )}

        {!primaryInvite && !error && (
          <div className="rounded-xl border border-border bg-muted/30 p-4 text-center space-y-3">
            <p className="text-sm font-medium text-foreground">
              No active pending invitations found for {sessionEmail}.
            </p>
            <Button
              type="button"
              onClick={() => router.replace("/onboarding")}
              className="w-full rounded-xl"
            >
              Create a New Company
            </Button>
          </div>
        )}

        {invitations.map((inv) => (
          <div
            key={inv.id}
            className="rounded-xl border border-border bg-card p-4 space-y-3 shadow-xs"
          >
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <Building2 className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-foreground truncate">
                  {inv.companyName || "Company Workspace"}
                </p>
                <p className="text-xs text-muted-foreground truncate">
                  Role: <span className="font-medium text-foreground">{inv.roleName}</span>
                  {inv.departmentName ? ` • ${inv.departmentName}` : ""}
                </p>
              </div>
            </div>

            {inv.designation && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Briefcase className="h-3.5 w-3.5" />
                <span>Designation: {inv.designation}</span>
              </div>
            )}

            <Button
              type="button"
              disabled={accepting || inv.emailMatches === false}
              onClick={() => handleAccept(inv)}
              className="w-full h-11 rounded-xl font-semibold gap-2"
            >
              {accepting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Joining Workspace…
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4" />
                  Accept Invitation &amp; Join
                </>
              )}
            </Button>
          </div>
        ))}
      </div>
    </>
  );
}

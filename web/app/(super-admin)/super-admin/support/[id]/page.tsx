"use client";

import React, { useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { useAuth } from "@/features/auth/components/auth-provider";
import { CRMPageContainer, CRMActionMenu } from "@/shared/components/crm";
import { formatTicketCode } from "@/shared/lib/ticket-utils";
import { AppIcon } from "@/shared/components/icons/icon-registry";
import { Button } from "@/shared/ui/button";
import { Input } from "@/shared/ui/input";
import { Textarea } from "@/shared/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/shared/ui/select";
import { toast } from "sonner";
import { cn } from "@/shared/lib/utils";
import { Loader2, ArrowLeft, MoreHorizontal } from "lucide-react";

import {
  STATUS_CONFIG,
  CATEGORY_OPTIONS,
  TicketAttachmentList,
  TicketMessageItem,
} from "@/features/help-center/components/ticket-shared";
import { formatRelativeTime } from "@/shared/utils/formatters";
import { UserAvatar } from "@/features/help-center/components/ticket-history/UserAvatar";
import { useSuperAdminTicketDetail } from "./hooks/use-super-admin-ticket-detail";
import {
  TicketDeleteDialog,
  TicketMediaPreviewDialog,
  type TicketPreviewMedia,
} from "./components/TicketDialogs";

export default function SuperAdminTicketDetailPage() {
  const params = useParams();
  const { user } = useAuth();
  const ticketId = params.id as string;

  const {
    ticket,
    loading,
    isEditingSubject,
    setIsEditingSubject,
    subjectDraft,
    setSubjectDraft,
    savingSubject,
    savingStatus,
    savingPriority,
    savingAssignee,
    savingCategory,
    replyText,
    setReplyText,
    isInternalNote,
    setIsInternalNote,
    sendingReply,
    isDeleteDialogOpen,
    setIsDeleteDialogOpen,
    deletingTicket,
    handleSaveSubject,
    handleStatusChange,
    handlePriorityChange,
    handleAssigneeChange,
    handleCategoryChange,
    handleSendReply,
    handleDeleteTicket,
  } = useSuperAdminTicketDetail(ticketId);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [previewMedia, setPreviewMedia] = useState<TicketPreviewMedia | null>(null);

  const copyId = (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    navigator.clipboard.writeText(id);
    setCopiedId(id);
    toast.success(`Copied ticket #${id}`);
    setTimeout(() => setCopiedId(null), 2000);
  };

  if (loading || !ticket) {
    return (
      <CRMPageContainer>
        {/* Full-Page Skeleton */}
        <div className="space-y-6 animate-pulse">
          {/* Header Skeleton */}
          <div className="flex items-center justify-between pb-4 border-b border-border/80">
            <div className="h-6 w-36 bg-muted/60 rounded-md" />
            <div className="h-8 w-20 bg-muted/60 rounded-lg" />
          </div>

          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <div className="h-7 w-32 bg-muted/60 rounded-lg" />
              <div className="h-7 w-24 bg-muted/50 rounded-lg" />
            </div>
            <div className="h-8 w-2/3 bg-muted/70 rounded-lg" />
            <div className="h-4 w-96 bg-muted/40 rounded" />
          </div>

          {/* 2-Column Skeleton Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 pt-4">
            <div className="lg:col-span-8 space-y-4">
              <div className="h-48 bg-muted/30 rounded-2xl border border-border/60" />
              <div className="h-32 bg-muted/20 rounded-2xl border border-border/60" />
              <div className="h-36 bg-muted/30 rounded-2xl border border-border/60" />
            </div>
            <div className="lg:col-span-4">
              <div className="h-80 bg-muted/30 rounded-2xl border border-border/60" />
            </div>
          </div>
        </div>
      </CRMPageContainer>
    );
  }

  // Deduplicate follow-up messages from initial ticket description
  const followUpMessages = (ticket.messages || []).filter(
    (m) => m.message?.trim() !== ticket.description?.trim()
  );

  return (
    <CRMPageContainer>
      {/* ── TOP UTILITY & BREADCRUMB BAR ── */}
      <div className="flex items-center justify-between gap-4 pb-4 border-b border-border/80">
        <Link
          href="/super-admin/support"
          className="inline-flex items-center gap-2 text-xs font-semibold text-muted-foreground hover:text-foreground transition-colors group"
        >
          <ArrowLeft className="w-3.5 h-3.5 transition-transform group-hover:-translate-x-0.5" />
          <span>Back to Support Inbox</span>
        </Link>

        {/* Action Controls: More Menu */}
        <div className="flex items-center gap-2">
          {/* Non-destructive More menu */}
          <CRMActionMenu
            trigger={
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-2.5 text-xs font-medium gap-1.5 rounded-lg border-border/80 hover:bg-muted cursor-pointer"
              >
                <MoreHorizontal className="w-3.5 h-3.5 text-muted-foreground" />
                <span>More</span>
              </Button>
            }
            items={[
              {
                label: "Delete Ticket",
                icon: "trash",
                variant: "destructive" as const,
                onClick: () => setIsDeleteDialogOpen(true),
              },
            ]}
          />
        </div>
      </div>

      {/* ── PRIMARY TICKET HEADER ── */}
      <div className="py-4 space-y-3">
        {/* Row 1: Badges */}
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Ticket Reference Code with Copy button */}
          <div
            role="button"
            tabIndex={0}
            onClick={(e) => copyId(ticket.ticketNumber, e)}
            className="font-mono text-xs font-bold text-primary bg-primary/10 hover:bg-primary/20 px-2.5 py-1 rounded-lg inline-flex items-center gap-1.5 cursor-pointer transition-colors border border-primary/20 group whitespace-nowrap shrink-0 select-none"
            title={`Click to copy ticket reference (${ticket.ticketNumber})`}
          >
            <span className="whitespace-nowrap font-mono">{formatTicketCode(ticket)}</span>
            {ticket.ticketNumber !== formatTicketCode(ticket) && (
              <span className="opacity-60 text-[10px] hidden sm:inline">({ticket.ticketNumber})</span>
            )}
            {copiedId === ticket.ticketNumber ? (
              <AppIcon name="check" size={13} className="text-emerald-500 shrink-0" />
            ) : (
              <AppIcon name="copy" size={13} className="text-primary/70 group-hover:text-primary shrink-0" />
            )}
          </div>

          {/* Workspace Pill */}
          {ticket.tenant && (
            <span className="text-[11px] font-medium text-muted-foreground bg-muted/60 px-2.5 py-1 rounded-lg border border-border/40 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <AppIcon name="companies" size={12} className="text-muted-foreground shrink-0" />
              <span className="font-semibold text-foreground">{ticket.tenant.name}</span>
              {ticket.tenant.plan && (
                <span className="text-[10px] text-muted-foreground/80 font-normal">
                  ({ticket.tenant.plan})
                </span>
              )}
            </span>
          )}

          {/* Category Pill */}
          {ticket.category && (
            <span className="text-[11px] font-medium text-muted-foreground bg-muted/40 px-2 py-0.5 rounded-md border border-border/30 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <AppIcon name="tag" size={11} className="text-primary/70 shrink-0" />
              {ticket.category}
            </span>
          )}
        </div>

        {/* Row 2: Subject with Inline Editing */}
        <div className="flex items-center gap-3">
          {isEditingSubject ? (
            <div className="flex items-center gap-2 flex-1 max-w-2xl">
              <Input
                value={subjectDraft}
                onChange={(e) => setSubjectDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleSaveSubject();
                  if (e.key === "Escape") {
                    setSubjectDraft(ticket.subject);
                    setIsEditingSubject(false);
                  }
                }}
                autoFocus
                className="h-10 text-base font-bold text-foreground"
                placeholder="Enter ticket subject..."
              />
              <Button
                size="sm"
                onClick={handleSaveSubject}
                disabled={savingSubject || !subjectDraft.trim()}
                className="h-10 px-3 text-xs font-semibold cursor-pointer shrink-0"
              >
                {savingSubject ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Save"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setSubjectDraft(ticket.subject);
                  setIsEditingSubject(false);
                }}
                className="h-10 px-3 text-xs cursor-pointer shrink-0"
              >
                Cancel
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 group">
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">
                {ticket.subject}
              </h1>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setIsEditingSubject(true)}
                className="h-7 px-2 text-xs text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground cursor-pointer rounded-md transition-opacity"
                title="Edit subject inline"
              >
                <AppIcon name="edit" size={13} className="mr-1" />
                Edit
              </Button>
            </div>
          )}
        </div>

        {/* Row 3: Metadata Summary */}
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <AppIcon name="user" size={12} className="text-primary/70" />
            Requester: <strong className="text-foreground font-semibold">{ticket.createdBy?.name || "Customer"}</strong>
            {ticket.createdBy?.email && (
              <span className="text-[11px] text-muted-foreground font-mono">
                &lt;{ticket.createdBy.email}&gt;
              </span>
            )}
          </span>
          <span className="text-border hidden sm:inline">•</span>
          <span className="flex items-center gap-1">
            <AppIcon name="clock" size={12} className="text-primary/70" />
            Submitted {formatRelativeTime(ticket.createdAt)}
          </span>
          <span className="text-border hidden sm:inline">•</span>
          <span>
            Last updated {formatRelativeTime(ticket.updatedAt)}
          </span>
        </div>
      </div>

      {/* ── TWO-COLUMN DESKTOP ENTERPRISE LAYOUT ── */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 pt-2 items-start">
        {/* ── LEFT / MAIN COLUMN: CONVERSATION TIMELINE & COMPOSER (8 COLS) ── */}
        <div className="lg:col-span-8 space-y-6">
          {/* Card 1: Initial Report Card */}
          <div className="rounded-2xl border border-border/80 bg-card overflow-hidden shadow-xs">
            {/* Card Header */}
            <div className="px-5 py-3.5 bg-muted/30 border-b border-border/60 flex items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                <UserAvatar name={ticket.createdBy?.name || "Customer"} size="sm" />
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-foreground">
                      {ticket.createdBy?.name || "Requester"}
                    </span>
                    <span className="text-[9px] font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-2 py-0.5 rounded-full border border-emerald-500/20">
                      Requester
                    </span>
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2.5">
                <span className="text-[10px] text-muted-foreground flex items-center gap-1 font-medium">
                  <AppIcon name="clock" size={12} className="opacity-50" />
                  {formatRelativeTime(ticket.createdAt)}
                </span>
                <span className="text-[9px] font-semibold text-muted-foreground bg-muted/80 px-2 py-0.5 rounded-md border border-border/50">
                  Initial Report
                </span>
              </div>
            </div>

            {/* Card Description */}
            <div className="p-5 sm:p-6 text-sm text-foreground/90 leading-relaxed whitespace-pre-wrap">
              {ticket.description || "No description provided."}
            </div>

            {/* Inline Attachments */}
            {ticket.attachments && ticket.attachments.length > 0 && (
              <div className="px-5 pb-5 border-t border-border/50 pt-4 bg-muted/10">
                <TicketAttachmentList
                  attachments={ticket.attachments}
                  onPreviewMedia={setPreviewMedia}
                />
              </div>
            )}
          </div>

          {/* Conversation Messages Timeline */}
          {followUpMessages.length > 0 && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 pb-1">
                <AppIcon name="messageSquare" size={14} className="text-primary" />
                <span className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                  Conversation Thread
                </span>
                <span className="text-[10px] font-bold bg-muted text-muted-foreground px-2 py-0.5 rounded-full">
                  {followUpMessages.length}
                </span>
              </div>

              {followUpMessages.map((msg) => (
                <TicketMessageItem
                  key={msg.id}
                  message={msg}
                  isSuperAdminView={true}
                  currentUserName="Super Admin"
                />
              ))}
            </div>
          )}

          {/* ── BOTTOM REPLY COMPOSER ── */}
          <div className="rounded-2xl border border-border/80 bg-card p-5 sm:p-6 shadow-xs space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-bold text-foreground">
                Compose Response
              </span>
              <div className="flex items-center gap-1 bg-muted/80 p-1 rounded-xl border border-border/60 text-xs">
                <button
                  type="button"
                  onClick={() => setIsInternalNote(false)}
                  className={cn(
                    "px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer",
                    !isInternalNote
                      ? "bg-background text-foreground shadow-xs border border-border/60"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <AppIcon name="messageSquare" size={13} className={!isInternalNote ? "text-primary" : "text-muted-foreground"} />
                  <span>Public Customer Reply</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsInternalNote(true)}
                  className={cn(
                    "px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer",
                    isInternalNote
                      ? "bg-amber-500/15 text-amber-800 dark:text-amber-200 border border-amber-500/30 shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <AppIcon name="lock" size={13} className={isInternalNote ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"} />
                  <span>Internal Staff Note</span>
                </button>
              </div>
            </div>

            <Textarea
              placeholder={
                isInternalNote
                  ? "Write an internal diagnostic note (visible ONLY to support staff and administrators)..."
                  : "Type your response to the customer. This will update the ticket and dispatch an instant notification..."
              }
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              className={cn(
                "text-xs sm:text-sm min-h-[110px] resize-none bg-background rounded-xl border-border/80 focus-visible:ring-2 focus-visible:ring-primary/20",
                isInternalNote && "border-amber-500/40 bg-amber-500/5 focus-visible:ring-amber-500/30"
              )}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  handleSendReply();
                }
              }}
            />

            <div className="flex items-center justify-between pt-1">
              <span className="text-[11px] text-muted-foreground flex items-center gap-1.5">
                Press <kbd className="font-mono bg-muted border border-border/70 px-1.5 py-0.5 rounded-md text-[10px] text-muted-foreground font-semibold">Cmd/Ctrl + Enter</kbd> to dispatch
              </span>
              <Button
                size="sm"
                onClick={handleSendReply}
                disabled={sendingReply || !replyText.trim()}
                className={cn(
                  "text-xs font-semibold gap-1.5 h-9 px-4 rounded-xl shadow-xs cursor-pointer transition-all",
                  isInternalNote
                    ? "bg-amber-600 hover:bg-amber-700 text-white"
                    : "bg-primary hover:bg-primary/90 text-primary-foreground"
                )}
              >
                {sendingReply ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Sending...
                  </>
                ) : (
                  <>
                    <AppIcon name="send" size={14} className="text-primary-foreground" />
                    {isInternalNote ? "Save Internal Note" : "Send Reply"}
                  </>
                )}
              </Button>
            </div>
          </div>
        </div>

        {/* ── RIGHT COLUMN: STICKY TICKET PROPERTIES SIDEBAR (4 COLS) ── */}
        <div className="lg:col-span-4 space-y-5 lg:sticky lg:top-6">
          {/* Ticket Management Controls Card */}
          <div className="rounded-2xl border border-border/80 bg-card p-5 shadow-xs space-y-4">
            <h3 className="text-xs font-bold text-foreground uppercase tracking-wider pb-2 border-b border-border/60">
              Ticket Properties
            </h3>

            {/* Status Inline Selector */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold text-muted-foreground">Status</label>
                {savingStatus && (
                  <span className="text-[10px] text-primary flex items-center gap-1">
                    <Loader2 className="w-2.5 h-2.5 animate-spin" /> Saving...
                  </span>
                )}
              </div>
              <Select value={ticket.status} onValueChange={handleStatusChange} disabled={savingStatus}>
                <SelectTrigger className="h-9 text-xs font-semibold px-3 rounded-xl border bg-background w-full gap-2 shadow-2xs cursor-pointer">
                  <span className="flex items-center gap-2">
                    <span
                      className={cn(
                        "w-2 h-2 rounded-full animate-pulse shrink-0",
                        STATUS_CONFIG[ticket.status]?.dotClass || "bg-blue-500"
                      )}
                    />
                    <SelectValue placeholder="Select status" />
                  </span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="OPEN">Open</SelectItem>
                  <SelectItem value="IN_PROGRESS">In Progress</SelectItem>
                  <SelectItem value="WAITING_FOR_USER">Waiting for User</SelectItem>
                  <SelectItem value="RESOLVED">Resolved</SelectItem>
                  <SelectItem value="CLOSED">Closed</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Priority Inline Selector */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold text-muted-foreground">Priority</label>
                {savingPriority && (
                  <span className="text-[10px] text-primary flex items-center gap-1">
                    <Loader2 className="w-2.5 h-2.5 animate-spin" /> Saving...
                  </span>
                )}
              </div>
              <Select value={ticket.priority} onValueChange={handlePriorityChange} disabled={savingPriority}>
                <SelectTrigger className="h-9 text-xs font-semibold px-3 rounded-xl border bg-background w-full gap-2 shadow-2xs cursor-pointer">
                  <span className="flex items-center gap-1.5">
                    {ticket.priority === "CRITICAL" && (
                      <AppIcon name="alert" size={13} className="text-rose-500 shrink-0" />
                    )}
                    <SelectValue placeholder="Select priority" />
                  </span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="LOW">Low</SelectItem>
                  <SelectItem value="MEDIUM">Medium</SelectItem>
                  <SelectItem value="HIGH">High</SelectItem>
                  <SelectItem value="CRITICAL">Critical</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Assignee Inline Selector */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold text-muted-foreground">Assignee</label>
                {savingAssignee && (
                  <span className="text-[10px] text-primary flex items-center gap-1">
                    <Loader2 className="w-2.5 h-2.5 animate-spin" /> Saving...
                  </span>
                )}
              </div>
              <Select
                value={ticket.assignedToId || "unassigned"}
                onValueChange={handleAssigneeChange}
                disabled={savingAssignee}
              >
                <SelectTrigger className="h-9 text-xs font-semibold px-3 rounded-xl border bg-background w-full gap-2 shadow-2xs cursor-pointer">
                  <AppIcon name="userPlus" size={13} className="text-muted-foreground shrink-0" />
                  <span className="truncate">
                    <SelectValue placeholder="Assignee" />
                  </span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="unassigned">Unassigned</SelectItem>
                  {user?.id && (
                    <SelectItem value={user.id}>
                      Assign to Me ({user.name || "Super Admin"})
                    </SelectItem>
                  )}
                </SelectContent>
              </Select>
            </div>

            {/* Category Inline Selector */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold text-muted-foreground">Category</label>
                {savingCategory && (
                  <span className="text-[10px] text-primary flex items-center gap-1">
                    <Loader2 className="w-2.5 h-2.5 animate-spin" /> Saving...
                  </span>
                )}
              </div>
              <Select
                value={ticket.category || "General Inquiry"}
                onValueChange={handleCategoryChange}
                disabled={savingCategory}
              >
                <SelectTrigger className="h-9 text-xs font-semibold px-3 rounded-xl border bg-background w-full gap-2 shadow-2xs cursor-pointer">
                  <AppIcon name="tag" size={13} className="text-muted-foreground shrink-0" />
                  <span className="truncate">
                    <SelectValue placeholder="Select category" />
                  </span>
                </SelectTrigger>
                <SelectContent>
                  {CATEGORY_OPTIONS.map((cat) => (
                    <SelectItem key={cat} value={cat}>
                      {cat}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Requester & Workspace Details Card */}
          <div className="rounded-2xl border border-border/80 bg-card p-5 shadow-xs space-y-4">
            <h3 className="text-xs font-bold text-foreground uppercase tracking-wider pb-2 border-b border-border/60">
              Requester & Organization
            </h3>

            {/* Requester Details */}
            <div className="space-y-2">
              <span className="text-[11px] font-semibold text-muted-foreground block">Customer Contact</span>
              <div className="flex items-center gap-3 p-2.5 rounded-xl bg-muted/40 border border-border/50">
                <UserAvatar name={ticket.createdBy?.name || "Customer"} size="md" />
                <div className="min-w-0">
                  <p className="text-xs font-bold text-foreground truncate">
                    {ticket.createdBy?.name || "Customer"}
                  </p>
                  {ticket.createdBy?.email && (
                    <p className="text-[11px] text-muted-foreground font-mono truncate">
                      {ticket.createdBy.email}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* Tenant / Organization Details */}
            {ticket.tenant && (
              <div className="space-y-2 pt-1">
                <span className="text-[11px] font-semibold text-muted-foreground block">Workspace</span>
                <div className="p-3 rounded-xl bg-muted/40 border border-border/50 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-foreground">{ticket.tenant.name}</span>
                    {ticket.tenant.plan && (
                      <span className="text-[9px] font-semibold uppercase px-2 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20">
                        {ticket.tenant.plan}
                      </span>
                    )}
                  </div>
                  {ticket.tenant.slug && (
                    <span className="text-[11px] text-muted-foreground font-mono block">
                      @{ticket.tenant.slug}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <TicketMediaPreviewDialog
        previewMedia={previewMedia}
        onClose={() => setPreviewMedia(null)}
      />

      <TicketDeleteDialog
        ticket={ticket}
        open={isDeleteDialogOpen}
        onOpenChange={setIsDeleteDialogOpen}
        deletingTicket={deletingTicket}
        onConfirm={handleDeleteTicket}
      />
    </CRMPageContainer>
  );
}

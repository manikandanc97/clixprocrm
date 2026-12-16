"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  fetchPlatformSupportTicketDetails,
  updatePlatformSupportTicketStatus,
  assignPlatformSupportTicket,
  updatePlatformSupportTicket,
  replyPlatformSupportTicket,
  deletePlatformSupportTicket,
  PlatformSupportTicket,
} from "@/shared/lib/api/super-admin.api";
import { STATUS_CONFIG, PRIORITY_CONFIG } from "@/features/help-center/components/ticket-shared";

function extractApiErrorMessage(err: unknown, fallback: string): string {
  const errObj = err as {
    response?: { data?: { message?: string } };
    message?: string;
  };
  return errObj?.response?.data?.message || errObj?.message || fallback;
}

export function useSuperAdminTicketDetail(ticketId: string) {
  const router = useRouter();
  const [ticket, setTicket] = useState<PlatformSupportTicket | null>(null);
  const [loading, setLoading] = useState(true);

  const [isEditingSubject, setIsEditingSubject] = useState(false);
  const [subjectDraft, setSubjectDraft] = useState("");
  const [savingSubject, setSavingSubject] = useState(false);

  const [savingStatus, setSavingStatus] = useState(false);
  const [savingPriority, setSavingPriority] = useState(false);
  const [savingAssignee, setSavingAssignee] = useState(false);
  const [savingCategory, setSavingCategory] = useState(false);

  const [replyText, setReplyText] = useState("");
  const [isInternalNote, setIsInternalNote] = useState(false);
  const [sendingReply, setSendingReply] = useState(false);

  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deletingTicket, setDeletingTicket] = useState(false);

  useEffect(() => {
    if (!ticketId) return;
    let active = true;
    fetchPlatformSupportTicketDetails(ticketId)
      .then((data) => {
        if (!active) return;
        setTicket(data);
        setSubjectDraft(data.subject);
      })
      .catch((err: unknown) => {
        if (!active) return;
        console.error("Failed to load ticket:", err);
        toast.error("Could not find ticket or load ticket thread.");
        router.push("/super-admin/support");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ticketId, router]);

  const handleSaveSubject = async () => {
    if (!ticket || !subjectDraft.trim() || subjectDraft.trim() === ticket.subject) {
      setIsEditingSubject(false);
      return;
    }
    try {
      setSavingSubject(true);
      const updated = await updatePlatformSupportTicket(ticket.id, {
        subject: subjectDraft.trim(),
      });
      setTicket(updated);
      setIsEditingSubject(false);
      toast.success("Subject updated successfully");
    } catch (err: unknown) {
      console.error("Failed to update subject:", err);
      toast.error(extractApiErrorMessage(err, "Failed to update subject"));
    } finally {
      setSavingSubject(false);
    }
  };

  const handleStatusChange = async (newStatus: string) => {
    if (!ticket || ticket.status === newStatus) return;
    try {
      setSavingStatus(true);
      const updated = await updatePlatformSupportTicketStatus(ticket.id, newStatus);
      setTicket(updated);
      toast.success(`Status changed to ${STATUS_CONFIG[newStatus]?.label || newStatus}`);
    } catch (err: unknown) {
      console.error("Failed to update status:", err);
      toast.error(extractApiErrorMessage(err, "Failed to update status"));
    } finally {
      setSavingStatus(false);
    }
  };

  const handlePriorityChange = async (newPriority: string) => {
    if (!ticket || ticket.priority === newPriority) return;
    try {
      setSavingPriority(true);
      const updated = await updatePlatformSupportTicket(ticket.id, {
        priority: newPriority,
      });
      setTicket(updated);
      toast.success(`Priority updated to ${PRIORITY_CONFIG[newPriority]?.label || newPriority}`);
    } catch (err: unknown) {
      console.error("Failed to update priority:", err);
      toast.error(extractApiErrorMessage(err, "Failed to update priority"));
    } finally {
      setSavingPriority(false);
    }
  };

  const handleAssigneeChange = async (newAssigneeId: string) => {
    if (!ticket) return;
    const targetId = newAssigneeId === "unassigned" ? null : newAssigneeId;
    if (ticket.assignedToId === targetId) return;
    try {
      setSavingAssignee(true);
      const updated = await assignPlatformSupportTicket(ticket.id, targetId);
      setTicket(updated);
      toast.success(targetId ? "Ticket assigned successfully" : "Ticket unassigned");
    } catch (err: unknown) {
      console.error("Failed to assign ticket:", err);
      toast.error(extractApiErrorMessage(err, "Failed to assign ticket"));
    } finally {
      setSavingAssignee(false);
    }
  };

  const handleCategoryChange = async (newCategory: string) => {
    if (!ticket || ticket.category === newCategory) return;
    try {
      setSavingCategory(true);
      const updated = await updatePlatformSupportTicket(ticket.id, {
        category: newCategory,
      });
      setTicket(updated);
      toast.success(`Category updated to ${newCategory}`);
    } catch (err: unknown) {
      console.error("Failed to update category:", err);
      toast.error(extractApiErrorMessage(err, "Failed to update category"));
    } finally {
      setSavingCategory(false);
    }
  };

  const handleSendReply = async () => {
    if (!ticket || !replyText.trim()) return;
    try {
      setSendingReply(true);
      const updated = await replyPlatformSupportTicket(
        ticket.id,
        replyText.trim(),
        isInternalNote
      );
      setTicket(updated);
      setReplyText("");
      toast.success(
        isInternalNote ? "Internal staff note recorded" : "Reply sent to customer"
      );
    } catch (err: unknown) {
      console.error("Failed to send reply:", err);
      toast.error(extractApiErrorMessage(err, "Failed to send response"));
    } finally {
      setSendingReply(false);
    }
  };

  const handleDeleteTicket = async () => {
    if (!ticket) return;
    try {
      setDeletingTicket(true);
      await deletePlatformSupportTicket(ticket.id);
      toast.success(`Ticket #${ticket.ticketNumber} permanently deleted`);
      setIsDeleteDialogOpen(false);
      router.push("/super-admin/support");
    } catch (err: unknown) {
      console.error("Failed to delete ticket:", err);
      toast.error(extractApiErrorMessage(err, "Failed to delete ticket"));
      setDeletingTicket(false);
    }
  };

  return {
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
  };
}

"use client";

import React from "react";
import { Loader2 } from "lucide-react";
import { AppIcon } from "@/shared/components/icons/icon-registry";
import { Button } from "@/shared/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui/dialog";
import { formatBytes } from "@/shared/lib/utils";
import { PlatformSupportTicket } from "@/shared/lib/api/super-admin.api";

export interface TicketPreviewMedia {
  filename: string;
  url: string;
  size?: number;
  contentType?: string;
  isImage: boolean;
  isVideo: boolean;
}

export function TicketMediaPreviewDialog({
  previewMedia,
  onClose,
}: {
  previewMedia: TicketPreviewMedia | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={!!previewMedia} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl p-0 overflow-hidden bg-card/95 border-border rounded-2xl shadow-2xl backdrop-blur-xl">
        <DialogHeader className="p-4 border-b border-border/60 flex flex-row items-center justify-between space-y-0">
          <DialogTitle className="text-sm font-bold truncate pr-6 text-foreground flex items-center gap-2">
            {previewMedia?.isVideo ? (
              <AppIcon name="video" size={16} className="text-indigo-500" />
            ) : (
              <AppIcon name="image" size={16} className="text-emerald-500" />
            )}
            <span className="truncate">{previewMedia?.filename}</span>
          </DialogTitle>
          <DialogDescription className="sr-only">
            Attached media preview lightbox
          </DialogDescription>
        </DialogHeader>

        <div className="p-4 flex items-center justify-center bg-black/5 dark:bg-black/60 min-h-[300px] max-h-[72vh] overflow-hidden select-none">
          {previewMedia?.isVideo ? (
            <video
              src={previewMedia.url}
              controls
              autoPlay
              className="max-h-[68vh] w-auto max-w-full rounded-xl shadow-2xl"
            />
          ) : previewMedia?.isImage ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={previewMedia.url}
              alt={previewMedia.filename}
              className="max-h-[68vh] w-auto max-w-full object-contain rounded-xl shadow-2xl"
            />
          ) : (
            <div className="text-center py-10">
              <AppIcon
                name="file"
                size={44}
                className="text-muted-foreground/40 mx-auto mb-2"
              />
              <p className="text-xs text-muted-foreground">
                Preview not available for this file type.
              </p>
            </div>
          )}
        </div>

        <div className="p-3.5 bg-muted/40 border-t border-border/60 flex items-center justify-between text-xs text-muted-foreground px-5">
          <span className="font-mono font-medium">
            {previewMedia?.size ? formatBytes(previewMedia.size) : ""}
          </span>
          <div className="flex items-center gap-2">
            <a
              href={previewMedia?.url}
              download={previewMedia?.filename}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground font-semibold text-xs hover:bg-primary/90 transition-colors shadow-2xs"
            >
              <AppIcon
                name="download"
                size={13}
                className="text-primary-foreground"
              />
              Download
            </a>
            <Button
              variant="outline"
              size="sm"
              onClick={onClose}
              className="h-8 text-xs cursor-pointer"
            >
              Close
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function TicketDeleteDialog({
  ticket,
  open,
  onOpenChange,
  deletingTicket,
  onConfirm,
}: {
  ticket: PlatformSupportTicket;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  deletingTicket: boolean;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-6 rounded-2xl">
        <DialogHeader className="pb-3">
          <DialogTitle className="text-base font-bold text-destructive flex items-center gap-2">
            <AppIcon name="alert" size={18} className="text-destructive" />
            Delete Ticket #{ticket.ticketNumber}?
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground pt-1.5 leading-relaxed">
            Are you sure you want to permanently delete this support ticket? All
            messages, internal notes, and uploaded attachments will be
            permanently removed. This action cannot be undone.
          </DialogDescription>
        </DialogHeader>

        <div className="p-3.5 bg-destructive/5 rounded-xl border border-destructive/20 text-xs text-foreground/80 space-y-1 my-1">
          <p className="font-semibold text-foreground truncate">
            {ticket.subject}
          </p>
          <p className="text-[11px] text-muted-foreground">
            Submitted by {ticket.createdBy?.name || "Customer"} (
            {ticket.tenant?.name})
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 pt-3 border-t border-border mt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={deletingTicket}
            className="text-xs h-8 cursor-pointer"
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={onConfirm}
            disabled={deletingTicket}
            className="text-xs h-8 gap-1.5 font-semibold cursor-pointer group"
          >
            {deletingTicket ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Deleting...
              </>
            ) : (
              <>
                <AppIcon
                  name="trash"
                  size={14}
                  className="text-destructive-foreground"
                />{" "}
                Delete Permanently
              </>
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

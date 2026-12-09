"use client";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@knotworking/ui/components/dialog";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { browserApi, errorMessage } from "@/lib/auth-client";

export const fieldApi = () => browserApi().v1.workspaces[":slug"]["field-service"];
export const selectClass = "border-input bg-background h-9 rounded-md border px-2 text-sm";
export const firstIssue = (issues: { message: string }[], fallback: string) => issues[0]?.message ?? fallback;

/** Runs a field service call with a toast, refreshing the page on success. */
export function useSubmit() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  async function run(call: () => Promise<unknown>, success: string, after?: () => void) {
    setPending(true);
    try {
      await call();
      after?.();
      router.refresh();
      toast.success(success);
      return true;
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    } finally {
      setPending(false);
    }
  }
  return { pending, run, router };
}

export function FormDialog({
  open,
  onClose,
  title,
  description,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      {open && (
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          {children}
        </DialogContent>
      )}
    </Dialog>
  );
}

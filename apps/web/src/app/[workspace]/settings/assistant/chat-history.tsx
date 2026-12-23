"use client";

import { Button } from "@knotworking/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@knotworking/ui/components/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@knotworking/ui/components/dialog";
import { Spinner } from "@knotworking/ui/components/spinner";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { useAssistant } from "@/lib/assistant-store";
import { errorMessage } from "@/lib/auth-client";

const chats = (n: number) => `${n} ${n === 1 ? "chat" : "chats"}`;

/** The viewer's stored chats in this workspace: how many, how long they are kept, and deleting them all. */
export function ChatHistory({ total, retentionMonths }: { total: number; retentionMonths: number | null }) {
  const router = useRouter();
  const { deleteAllConversations } = useAssistant();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);

  const deleteAll = async () => {
    setPending(true);
    try {
      toast.success(`Deleted ${chats(await deleteAllConversations())}`);
      setOpen(false);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="workspace-content pb-8">
      <Card>
        <CardHeader>
          <CardTitle>Chat history</CardTitle>
          <CardDescription>
            Only you can see your chats.{" "}
            {retentionMonths
              ? `This workspace deletes a chat ${retentionMonths} ${retentionMonths === 1 ? "month" : "months"} after you last used it.`
              : "They are kept until you delete them."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex items-center justify-between gap-4">
          <p className="text-sm">
            {total === 0 ? "You have no chats in this workspace." : `${chats(total)} in this workspace`}
          </p>
          <Button variant="outline" disabled={total === 0} onClick={() => setOpen(true)}>
            Delete all chats
          </Button>
        </CardContent>
      </Card>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete all your chats?</DialogTitle>
            <DialogDescription>
              Every chat you have in this workspace is deleted, and any reply still being written stops. Chats
              in your other workspaces stay. This can&apos;t be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button variant="destructive" onClick={deleteAll} disabled={pending}>
              {pending && <Spinner />} Delete all
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

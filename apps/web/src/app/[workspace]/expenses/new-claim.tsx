"use client";

import { expenseClaimCreateSchema } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@knotworking/ui/components/dialog";
import { Input } from "@knotworking/ui/components/input";
import { Label } from "@knotworking/ui/components/label";
import { Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

export function NewExpenseClaim({ currency }: { currency: string }) {
  const { slug, can } = useWorkspace();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  if (!can("expenses", "write")) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setError("");
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm">
          <Plus /> New claim
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New expense claim</DialogTitle>
          <DialogDescription>Choose the currency you’ll use for every line in this claim.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const input = expenseClaimCreateSchema.safeParse(
              Object.fromEntries(new FormData(e.currentTarget)),
            );
            if (!input.success) {
              setError(input.error.issues[0]!.message);
              return;
            }
            start(async () => {
              setError("");
              try {
                const claim = await unwrap(
                  browserApi().v1.workspaces[":slug"].expenses.claims.$post({
                    param: { slug },
                    json: input.data,
                  }),
                );
                setOpen(false);
                router.push(`/${slug}/expenses/${claim.id}`);
              } catch (error) {
                setError(errorMessage(error));
              }
            });
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="expense-title">Title</Label>
            <Input id="expense-title" name="title" maxLength={100} required autoFocus />
          </div>
          <div className="space-y-1">
            <Label htmlFor="expense-currency">Currency code</Label>
            <Input id="expense-currency" name="currency" defaultValue={currency} maxLength={3} required />
          </div>
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <Button disabled={pending}>Create draft</Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

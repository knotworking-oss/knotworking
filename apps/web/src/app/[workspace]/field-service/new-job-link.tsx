"use client";

import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";
import { useWorkspace } from "@/lib/workspace-store";

/** "New job", for people who can write in Field service. */
export function NewJobLink() {
  const { slug, can, viewer } = useWorkspace();
  if (viewer.role === "guest" || !can("field_service", "write")) return null;
  return (
    <Button asChild size="sm">
      <Link href={`/${slug}/field-service/jobs/new`}>New job</Link>
    </Button>
  );
}

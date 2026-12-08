import type { ReactNode } from "react";
import { requireModule } from "@/lib/api";

export default async function Layout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ workspace: string }>;
}) {
  await requireModule((await params).workspace, "field_service");
  return children;
}

import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getAuthConfig } from "@/lib/api";
import { SetupForm } from "./setup-form";

export const metadata: Metadata = { title: "Set up Knotworking" };

export default async function SetupPage() {
  const config = await getAuthConfig();
  if (!config.needsSetup) redirect("/login");
  return <SetupForm />;
}

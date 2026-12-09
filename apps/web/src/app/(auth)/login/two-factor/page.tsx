import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getOptionalMe } from "@/lib/api";
import { TwoFactorChallenge } from "./challenge";

export const metadata: Metadata = { title: "Two-factor verification" };

/**
 * The second sign-in step. The password step left a short-lived, http-only challenge cookie (10
 * minutes); without it the verification is refused and the person signs in again.
 */
export default async function TwoFactorPage() {
  if (await getOptionalMe()) redirect("/");
  return <TwoFactorChallenge />;
}

import type { Metadata } from "next";
import { ImpactPage } from "@/components/impact-page";

export const metadata: Metadata = { title: "Recall impact" };

export default function Page(props: Omit<Parameters<typeof ImpactPage>[0], "quality">) {
  return <ImpactPage {...props} quality />;
}

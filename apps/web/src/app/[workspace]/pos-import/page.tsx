import { RetailPage, retailTitles } from "@/components/retail-page";

export const metadata = { title: retailTitles.pos_import };

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ offset?: string; facility?: string }>;
}) {
  const [{ workspace }, { offset, facility }] = await Promise.all([params, searchParams]);
  return <RetailPage slug={workspace} kind="pos_import" offset={offset} facility={facility} />;
}

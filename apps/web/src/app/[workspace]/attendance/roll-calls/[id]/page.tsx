import { facilityTimeZone } from "@knotworking/core";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { getBootstrap, getRollCall } from "@/lib/api";
import { siteDateTime } from "@/lib/attendance-format";
import { RollCallView } from "../../roll-call";

export const metadata: Metadata = { title: "Roll call" };

export default async function RollCallPage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  const [call, boot] = await Promise.all([getRollCall(slug, id), getBootstrap(slug)]);
  const facility = boot.facilities.find((f) => f.id === call.facilityId);
  const timeZone = facilityTimeZone(facility, boot.workspace.timeZone);
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">
          <Link href={`/${slug}/attendance`} className="text-muted-foreground hover:text-foreground">
            Attendance
          </Link>{" "}
          / Roll call · {facility?.name}
        </h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content flex flex-col gap-4 py-8">
          <p className="text-sm text-muted-foreground">
            Started {siteDateTime(call.startedAt, timeZone)}
            {call.endedAt && `, ended ${siteDateTime(call.endedAt, timeZone)}`}
            {call.endedByName && ` by ${call.endedByName}`}.
          </p>
          <RollCallView key={call.id} slug={slug} call={call} />
        </div>
      </div>
    </>
  );
}

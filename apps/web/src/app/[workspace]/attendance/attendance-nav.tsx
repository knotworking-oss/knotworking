"use client";

import { Tabs, TabsList, TabsTrigger } from "@knotworking/ui/components/tabs";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useWorkspace } from "@/lib/workspace-store";
import { FacilityPicker } from "@/components/facilities";

export function AttendanceFacility({ facilityId }: { facilityId: string }) {
  const { facilities, facilityNoun } = useWorkspace();
  const router = useRouter();
  const current = facilities.find((f) => f.id === facilityId);
  return (
    <>
      <div className="print:hidden">
        <FacilityPicker
          id="attendance-facility"
          facilities={facilities}
          value={facilityId}
          noun={facilityNoun}
          onChange={(id) => {
            const picked = facilities.find((f) => f.id === id);
            if (!picked) return;
            const url = new URL(window.location.href);
            url.searchParams.set("facility", picked.code);
            router.replace(url.pathname + url.search);
          }}
        />
      </div>
      <p
        className={
          facilities.filter((f) => f.status === "active").length > 1
            ? "hidden print:block"
            : "text-sm text-muted-foreground"
        }
      >
        {current?.name}
      </p>
    </>
  );
}

/** Tabs across the Attendance pages, by what the viewer may see. */
export function AttendanceNav({ slug, facilityId }: { slug: string; facilityId?: string }) {
  const pathname = usePathname();
  const { can, facilityAccess, facilities } = useWorkspace();
  const base = `/${slug}/attendance`;
  const code = facilities.find((f) => f.id === facilityId)?.code;
  const tabs = [
    { href: base, label: "On site" },
    ...(can("attendance", "write") ? [{ href: `${base}/shifts`, label: "Shifts" }] : []),
    ...(can("attendance", "manage")
      ? [
          ...(facilityAccess.all ? [{ href: `${base}/payroll`, label: "Payroll" }] : []),
          { href: `${base}/settings`, label: "Settings & kiosks" },
        ]
      : []),
  ];
  const active =
    [...tabs].reverse().find((t) => t.href !== base && pathname.startsWith(t.href))?.href ?? base;
  return (
    <Tabs value={active}>
      <TabsList>
        {tabs.map((t) => (
          <TabsTrigger key={t.href} value={t.href} asChild>
            <Link href={code ? t.href + "?facility=" + encodeURIComponent(code) : t.href}>{t.label}</Link>
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

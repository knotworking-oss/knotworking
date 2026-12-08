import Link from "next/link";
import { cn } from "@knotworking/ui/lib/utils";

const tabs = [
  { key: "openings", label: "Openings", href: "" },
  { key: "candidates", label: "Candidates", href: "/candidates" },
  { key: "interviews", label: "My interviews", href: "/interviews" },
  { key: "settings", label: "Settings", href: "/settings" },
] as const;

/** The module's sections. Candidates and interviews are for the hiring side (write access). */
export function RecruitmentTabs({
  slug,
  current,
  hiring,
}: {
  slug: string;
  current: (typeof tabs)[number]["key"];
  hiring: boolean;
}) {
  return (
    <nav className="flex gap-1 border-b text-sm" aria-label="Recruitment">
      {tabs
        .filter((t) => hiring || t.key === "openings" || t.key === "settings")
        .map((t) => (
          <Link
            key={t.key}
            href={`/${slug}/recruitment${t.href}`}
            aria-current={t.key === current ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-3 py-2",
              t.key === current
                ? "border-foreground font-medium"
                : "border-transparent text-muted-foreground",
            )}
          >
            {t.label}
          </Link>
        ))}
    </nav>
  );
}

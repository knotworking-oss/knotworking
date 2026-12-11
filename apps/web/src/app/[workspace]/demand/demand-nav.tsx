import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";

/** Switches between the demand plan (grid) and the list of lines. */
export function DemandNav({
  slug,
  current,
  facility,
}: {
  slug: string;
  current: "plan" | "cover" | "materials" | "lines";
  facility?: string | undefined;
}) {
  const suffix = facility ? `?facility=${encodeURIComponent(facility)}` : "";
  return (
    <nav className="flex flex-wrap gap-1" aria-label="Demand views">
      <Button variant={current === "plan" ? "secondary" : "ghost"} size="sm" asChild>
        <Link href={`/${slug}/demand${suffix}`} aria-current={current === "plan" ? "page" : undefined}>
          Plan
        </Link>
      </Button>
      <Button variant={current === "cover" ? "secondary" : "ghost"} size="sm" asChild>
        <Link href={`/${slug}/demand/cover${suffix}`} aria-current={current === "cover" ? "page" : undefined}>
          Cover
        </Link>
      </Button>
      <Button variant={current === "materials" ? "secondary" : "ghost"} size="sm" asChild>
        <Link
          href={`/${slug}/demand/materials${suffix}`}
          aria-current={current === "materials" ? "page" : undefined}
        >
          Materials
        </Link>
      </Button>
      <Button variant={current === "lines" ? "secondary" : "ghost"} size="sm" asChild>
        <Link href={`/${slug}/demand/lines${suffix}`} aria-current={current === "lines" ? "page" : undefined}>
          Lines and imports
        </Link>
      </Button>
    </nav>
  );
}

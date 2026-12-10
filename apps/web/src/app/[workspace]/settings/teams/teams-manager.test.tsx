/**
 * The team list under the switcher: labels filter it, chips show while more than one facility is
 * shown (all or several), and a label naming a facility the viewer can't see reads as unlabelled,
 * so nothing hints that the facility exists.
 */
import { ALL_FACILITIES, facilityAccessFromSnapshot } from "@knotworking/core";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeStoredSelection } from "@/lib/facilities";
import { TeamsManager } from "./teams-manager";

const state = vi.hoisted(() => ({ workspace: {} as Record<string, unknown> }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/workspace-store", () => ({ useWorkspace: () => state.workspace }));
vi.mock("@/lib/auth-client", () => ({
  browserApi: () => ({}),
  unwrap: async (x: unknown) => x,
  errorMessage: String,
}));

const facility = (id: string, code: string) =>
  ({ id, code, name: `${code} site`, region: null, status: "active", cap: "full" }) as const;
const LEEDS = facility("fa", "LEEDS");
const YORK = facility("fb", "YORK");
const BRISTOL = facility("fc", "BRISTOL");

const team = (id: string, key: string, facilityId: string | null) => ({
  id,
  key,
  name: `${key} crew`,
  icon: null,
  color: "gray" as const,
  description: null,
  facilityId,
  memberCount: 1,
  stateCount: 4,
});
const teams = [team("t1", "LDS", "fa"), team("t2", "YRK", "fb"), team("t3", "BRS", "fc")];

function workspace(facilities: (typeof LEEDS)[], all: boolean) {
  state.workspace = {
    slug: "acme",
    viewer: { id: "u1", role: "member" },
    facilities,
    defaultFacilityId: null,
    facilityNoun: null,
    facilityAccess: all ? ALL_FACILITIES : facilityAccessFromSnapshot(false, facilities),
  };
}

const mount = () => render(<TeamsManager slug="acme" canManage={false} teams={teams} archived={[]} />);
const listed = () =>
  screen
    .getAllByRole("link")
    .map((a) => a.getAttribute("href"))
    .filter(Boolean);
const chips = () => ["LEEDS", "YORK", "BRISTOL"].filter((code) => screen.queryByText(code));

beforeEach(() => window.localStorage.clear());

describe("TeamsManager under the facility switcher", () => {
  it("shows chips with all facilities, and with several selected", () => {
    workspace([LEEDS, YORK, BRISTOL], true);
    const view = mount();
    expect(chips()).toEqual(["LEEDS", "YORK", "BRISTOL"]);
    view.unmount();
    writeStoredSelection("u1", "acme", ["fa", "fb"]);
    mount();
    expect(listed()).toEqual(["/acme/settings/teams/LDS", "/acme/settings/teams/YRK"]);
    expect(chips()).toEqual(["LEEDS", "YORK"]);
  });

  it("hides the chips with one facility selected", () => {
    workspace([LEEDS, YORK, BRISTOL], true);
    writeStoredSelection("u1", "acme", ["fa"]);
    mount();
    expect(listed()).toEqual(["/acme/settings/teams/LDS"]);
    expect(chips()).toEqual([]);
    expect(screen.getByText(/2 teams are labelled with another facility/)).toBeTruthy();
  });

  it("treats a label the viewer can't see as unlabelled: listed, and never counted as hidden", () => {
    // Restricted to Leeds and York; Bristol's team is labelled with a facility they can't see.
    workspace([LEEDS, YORK], false);
    writeStoredSelection("u1", "acme", ["fa"]);
    const view = mount();
    expect(listed()).toEqual(["/acme/settings/teams/LDS", "/acme/settings/teams/BRS"]);
    expect(screen.getByText(/1 team is labelled with another facility/)).toBeTruthy();
    expect(view.container.textContent).not.toContain("BRISTOL");
  });
});

/**
 * The facility switcher (docs/plans/multi-site.md, section 6), through the real sidebar and
 * workspace store: hidden with one facility, a filter over the member's own snapshot (team labels
 * here), remembered on the device, starting from the member's default facility, keyboard operable,
 * and keeping a list page's `?facility=` link in step.
 */
import { SidebarProvider } from "@knotworking/ui/components/sidebar";
import { TooltipProvider } from "@knotworking/ui/components/tooltip";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bootstrap } from "@/lib/api";
import { WorkspaceProvider } from "@/lib/workspace-store";
import { makeBootstrap } from "@/test/fixtures";
import { AppSidebar } from "./app-sidebar";

const mocks = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), pathname: "/acme/my-tasks" }));

vi.mock("next/navigation", () => {
  const router = { push: mocks.push, replace: mocks.replace, refresh: vi.fn() };
  return { useRouter: () => router, usePathname: () => mocks.pathname };
});
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/sync-push", () => ({ connectSyncPush: () => () => {} }));
vi.mock("@/lib/auth-client", () => ({
  browserApi: () => ({}),
  unwrap: async (x: unknown) => x,
  errorMessage: String,
}));
vi.mock("./user-menu", () => ({ UserMenu: () => <div>user menu</div> }));
vi.mock("./new-task-dialog", () => ({ useNewTask: () => () => {} }));

Element.prototype.scrollIntoView = () => {};
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
vi.stubGlobal("matchMedia", (query: string) => ({
  matches: false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent: () => false,
}));

const LEEDS = {
  id: "fa",
  code: "LEEDS",
  name: "Leeds bakery",
  region: "North",
  status: "active",
  cap: "full",
};
const YORK = { id: "fb", code: "YORK", name: "York outlet", region: "North", status: "active", cap: "full" };
const BRISTOL = {
  id: "fc",
  code: "BRISTOL",
  name: "Bristol kitchen",
  region: null,
  status: "active",
  cap: "full",
};
const OLD = { id: "fd", code: "OLD", name: "Old depot", region: null, status: "archived", cap: "full" };

const teams = [
  { id: "t-leeds", key: "LDS", name: "Leeds crew", facilityId: "fa" },
  { id: "t-york", key: "YRK", name: "York crew", facilityId: "fb" },
  { id: "t-group", key: "OPS", name: "Operations", facilityId: null },
];

function mount(
  opts: {
    facilities?: (typeof LEEDS | typeof OLD)[];
    viewerFacilities?: { all: boolean; defaultFacilityId: string | null };
    noun?: string | null;
  } = {},
) {
  const boot = makeBootstrap([], {
    workspace: { ...makeBootstrap().workspace, facilityNoun: opts.noun ?? null },
    teams,
    facilities: opts.facilities ?? [LEEDS, YORK, BRISTOL],
    viewerFacilities: opts.viewerFacilities ?? { all: true, defaultFacilityId: null },
  } as unknown as Partial<Bootstrap>);
  return render(
    <WorkspaceProvider boot={boot} slug="acme" viewer={{ id: "u1", role: "member" }}>
      <TooltipProvider>
        <SidebarProvider>
          <AppSidebar
            workspace={{ slug: "acme", name: "Acme", icon: null }}
            user={{ name: "Ada", email: "ada@example.com" }}
            teams={teams.map((t) => ({ ...t, icon: null, openCount: 0 }))}
            myTaskCount={0}
            unreadCount={0}
            initialDefaultArea={null}
            initialLastArea={null}
            initialTeamsCollapsed={false}
          />
        </SidebarProvider>
      </TooltipProvider>
    </WorkspaceProvider>,
  );
}

const switcher = () => screen.queryByRole("button", { name: /^(Facility|Outlet): / });
const teamLinks = () =>
  screen
    .getAllByRole("link")
    .map((a) => a.getAttribute("href"))
    .filter((href) => href?.startsWith("/acme/team/"));
const open = () => fireEvent.pointerDown(switcher()!, { button: 0, ctrlKey: false });

beforeEach(() => {
  mocks.replace.mockClear();
  mocks.pathname = "/acme/my-tasks";
  window.localStorage.clear();
  window.history.replaceState(null, "", "/acme/my-tasks");
});

describe("FacilitySwitcher", () => {
  it("is hidden while the member is offered one active facility", () => {
    const single = mount({ facilities: [LEEDS] });
    expect(switcher()).toBeNull();
    single.unmount();
    // An archived facility doesn't count: it has left the switcher.
    mount({ facilities: [LEEDS, OLD] });
    expect(switcher()).toBeNull();
    expect(teamLinks()).toEqual(["/acme/team/LDS", "/acme/team/YRK", "/acme/team/OPS"]);
  });

  it("filters the team list by label, and remembers the choice on this device", () => {
    const view = mount();
    expect(switcher()?.textContent).toContain("All facilities");
    expect(teamLinks()).toHaveLength(3);
    open();
    const menu = screen.getByRole("menu");
    // Grouped by region, the archived facility left out.
    expect(within(menu).getByText("North")).toBeTruthy();
    expect(within(menu).queryByText("Old depot")).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /York outlet/ }));
    expect(switcher()?.textContent).toContain("York outlet");
    // A team labelled with another facility is filtered out; a group team stays.
    expect(teamLinks()).toEqual(["/acme/team/YRK", "/acme/team/OPS"]);
    expect(JSON.parse(window.localStorage.getItem("knw:facility-selection:u1:acme")!)).toEqual(["fb"]);
    view.unmount();
    mount();
    expect(switcher()?.textContent).toContain("York outlet");
    expect(teamLinks()).toEqual(["/acme/team/YRK", "/acme/team/OPS"]);
  });

  it("starts from the member's default facility, in the workspace's own word", () => {
    mount({ viewerFacilities: { all: true, defaultFacilityId: "fc" }, noun: "outlet" });
    expect(switcher()?.getAttribute("aria-label")).toBe("Outlet: Bristol kitchen");
    expect(teamLinks()).toEqual(["/acme/team/OPS"]);
  });

  it("shows several facilities from a checklist", () => {
    mount();
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Several facilities…" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Bristol kitchen/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Show" }));
    expect(switcher()?.textContent).toContain("2 facilities");
    expect(teamLinks()).toEqual(["/acme/team/LDS", "/acme/team/YRK", "/acme/team/OPS"]);
  });

  it("is operable from the keyboard", async () => {
    mount();
    const trigger = switcher()!;
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const menu = await screen.findByRole("menu");
    const item = within(menu).getByRole("menuitemradio", { name: /Leeds bakery/ });
    act(() => item.focus());
    fireEvent.keyDown(item, { key: "Enter" });
    expect(switcher()?.textContent).toContain("Leeds bakery");
  });

  it("keeps a list page's ?facility= link in step", () => {
    mocks.pathname = "/acme/settings/teams";
    window.history.replaceState(null, "", "/acme/settings/teams?facility=LEEDS&view=list");
    mount();
    open();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /York outlet/ }));
    expect(mocks.replace).toHaveBeenCalledWith("/acme/settings/teams?facility=YORK&view=list");
  });

  it("never shows a restricted member's teams as hidden, since a label doesn't restrict", () => {
    // Restricted to Leeds: no switcher, and every team is listed, York's included.
    mount({ facilities: [LEEDS], viewerFacilities: { all: false, defaultFacilityId: "fa" } });
    expect(switcher()).toBeNull();
    expect(teamLinks()).toEqual(["/acme/team/LDS", "/acme/team/YRK", "/acme/team/OPS"]);
  });
});

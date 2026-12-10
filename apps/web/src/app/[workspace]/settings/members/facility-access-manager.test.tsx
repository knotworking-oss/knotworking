import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessPayload, FacilityAccessManager } from "./facility-access-manager";
import { InviteDialog } from "./members-manager";

const mocks = vi.hoisted(() => ({ put: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/auth-client", () => ({
  browserApi: () => ({
    v1: { workspaces: { ":slug": { members: { ":userId": { "facility-access": { $put: mocks.put } } } } } },
  }),
  unwrap: async (x: unknown) => x,
  errorMessage: String,
}));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const facilities = [
  { id: "fa", code: "LEEDS", name: "Leeds bakery", region: "North", status: "active" as const },
  { id: "fb", code: "YORK", name: "York outlet", region: "North", status: "active" as const },
  { id: "fc", code: "BRISTOL", name: "Bristol kitchen", region: null, status: "active" as const },
];
const member = (overrides: Record<string, unknown>) =>
  ({
    userId: "u",
    name: "Someone",
    role: "member",
    locked: false,
    scope: "all",
    facilities: [],
    defaultFacilityId: null,
    ...overrides,
  }) as never;
const members = [
  member({ userId: "owner", name: "Ada", role: "owner", locked: true }),
  member({ userId: "marcus", name: "Marcus" }),
  member({ userId: "guest", name: "Gail", role: "guest", scope: "selected" }),
];

beforeEach(() => {
  mocks.put.mockReset().mockResolvedValue({});
  mocks.refresh.mockReset();
});

describe("accessPayload", () => {
  it("sends no list for all, each ticked facility with its cap for selected, and drops a stale default", () => {
    expect(accessPayload({ scope: "all", caps: { fa: "full" }, defaultFacilityId: "fb" })).toEqual({
      scope: "all",
      facilities: [],
      defaultFacilityId: "fb",
    });
    expect(accessPayload({ scope: "selected", caps: { fa: "read" }, defaultFacilityId: "fb" })).toEqual({
      scope: "selected",
      facilities: [{ facilityId: "fa", cap: "read" }],
      defaultFacilityId: null,
    });
  });
});

describe("FacilityAccessManager", () => {
  it("shows owners and admins as always all, with nothing to edit", () => {
    render(<FacilityAccessManager slug="acme" members={members} facilities={facilities} noun={null} />);
    expect(screen.getByText("Always all (owner)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit facility access of Ada" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit facility access of Marcus" })).toBeTruthy();
    expect(screen.getByText("No facilities")).toBeTruthy();
  });

  it("limits a member to a region, with a read-only facility and a default, from the keyboard", async () => {
    render(<FacilityAccessManager slug="acme" members={members} facilities={facilities} noun="outlet" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit outlet access of Marcus" }));
    const dialog = screen.getByRole("dialog");
    const selected = within(dialog).getByRole("radio", { name: "Selected outlets" });
    selected.focus();
    fireEvent.click(selected);
    fireEvent.click(within(dialog).getByRole("button", { name: "Select all in North" }));
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Access at York outlet" }), {
      target: { value: "read" },
    });
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Starts on" }), {
      target: { value: "fa" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.put).toHaveBeenCalled());
    expect(mocks.put).toHaveBeenCalledWith({
      param: { slug: "acme", userId: "marcus" },
      json: {
        scope: "selected",
        facilities: [
          { facilityId: "fa", cap: "full" },
          { facilityId: "fb", cap: "read" },
        ],
        defaultFacilityId: "fa",
      },
    });
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
  });
});

describe("InviteDialog", () => {
  const props = {
    open: true,
    onOpenChange: () => {},
    roles: ["admin", "member", "guest"] as never,
    slug: "acme",
    onInvited: () => {},
  };

  it("tells the inviter a new guest starts with no facilities", () => {
    render(<InviteDialog {...props} defaultRole="guest" facilityCount={2} facilityNoun="outlet" />);
    expect(screen.getByText("A new guest starts with no outlets")).toBeTruthy();
  });

  it("says nothing for members, or in a workspace with one facility", () => {
    const view = render(<InviteDialog {...props} facilityCount={2} />);
    expect(screen.queryByText(/starts with no/)).toBeNull();
    view.unmount();
    render(<InviteDialog {...props} defaultRole="guest" facilityCount={1} />);
    expect(screen.queryByText(/starts with no/)).toBeNull();
  });
});

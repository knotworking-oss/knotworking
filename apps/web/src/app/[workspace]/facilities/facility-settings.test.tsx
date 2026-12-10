import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FacilityForm, FacilitySettings } from "./facility-settings";

const mocks = vi.hoisted(() => ({ patch: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/lib/auth-client", () => ({
  browserApi: () => ({
    v1: {
      workspaces: {
        ":slug": {
          facilities: { ":id": { $patch: mocks.patch }, settings: { $patch: mocks.patch }, $post: vi.fn() },
          members: { ":userId": { "facility-access": { $put: vi.fn() } } },
        },
      },
    },
  }),
  unwrap: async (x: unknown) => x,
  errorMessage: String,
}));

const site = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    code: id.toUpperCase(),
    name: `Site ${id}`,
    kind: "other",
    status: "active",
    region: null,
    address: null,
    phone: null,
    timeZone: null,
    cap: "full",
    ...extra,
  }) as never;

beforeEach(() => {
  mocks.patch.mockReset().mockResolvedValue({});
});

describe("FacilityForm", () => {
  it("keeps the time zone hidden until the workspace has a second facility", () => {
    const onSubmit = vi.fn();
    const view = render(
      <FacilityForm pending={false} showTimeZone={false} timeZones={[]} onSubmit={onSubmit} />,
    );
    expect(screen.queryByLabelText("Time zone")).toBeNull();
    view.unmount();
    render(<FacilityForm pending={false} showTimeZone timeZones={["Europe/London"]} onSubmit={onSubmit} />);
    expect(screen.getByLabelText("Time zone")).toBeTruthy();
  });

  it("sends every detail, with an empty time zone following the workspace", () => {
    const onSubmit = vi.fn();
    render(<FacilityForm pending={false} showTimeZone timeZones={[]} onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText("Facility code"), { target: { value: "leeds" } });
    fireEvent.change(screen.getByLabelText("Facility name"), { target: { value: "Leeds" } });
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "factory" } });
    fireEvent.change(screen.getByLabelText("Region"), { target: { value: "North" } });
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "1 Mill Lane" } });
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "0113" } });
    fireEvent.click(screen.getByRole("button", { name: "Add facility" }));
    expect(onSubmit.mock.calls[0]![0]).toEqual({
      code: "leeds",
      name: "Leeds",
      kind: "factory",
      region: "North",
      address: "1 Mill Lane",
      phone: "0113",
      timeZone: null,
    });
  });

  it("clears the time zone with the rest of the form once a facility is added", () => {
    render(
      <FacilityForm
        pending={false}
        showTimeZone
        timeZones={["Europe/London"]}
        onSubmit={(_json, form) => form.reset()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Facility code"), { target: { value: "york" } });
    fireEvent.change(screen.getByLabelText("Facility name"), { target: { value: "York" } });
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "Europe/London" } });
    fireEvent.click(screen.getByRole("button", { name: "Add facility" }));
    expect((screen.getByLabelText("Facility code") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Time zone") as HTMLInputElement).value).toBe("");
  });

  it("refuses a zone that isn't an IANA name", () => {
    render(<FacilityForm pending={false} showTimeZone timeZones={[]} onSubmit={() => {}} />);
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "GMT+1" } });
    expect((screen.getByRole("button", { name: "Add facility" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("FacilitySettings status", () => {
  const base = {
    slug: "acme",
    assignments: null,
    members: [],
    access: [],
    facilityNoun: null,
    timeZones: [],
  };

  it("won't archive the primary facility, and archives and restores the others", async () => {
    const main = site("main");
    const york = site("york");
    const view = render(
      <FacilitySettings {...base} facilities={[main, york]} site={main} primaryFacilityId="main" />,
    );
    expect((screen.getByRole("button", { name: "Archive facility" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    view.unmount();
    const other = render(
      <FacilitySettings {...base} facilities={[main, york]} site={york} primaryFacilityId="main" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Archive facility" }));
    await vi.waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith({
        param: { slug: "acme", id: "york" },
        json: { status: "archived" },
      }),
    );
    other.unmount();
    const archived = site("york", { status: "archived" });
    render(
      <FacilitySettings {...base} facilities={[main, archived]} site={archived} primaryFacilityId="main" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore facility" }));
    await vi.waitFor(() =>
      expect(mocks.patch).toHaveBeenLastCalledWith({
        param: { slug: "acme", id: "york" },
        json: { status: "active" },
      }),
    );
  });

  it("sets the primary facility and the word the app uses", async () => {
    render(<FacilitySettings {...base} facilities={[site("main"), site("york")]} primaryFacilityId="main" />);
    fireEvent.change(screen.getByLabelText("Call them"), { target: { value: "outlet" } });
    await vi.waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith({ param: { slug: "acme" }, json: { facilityNoun: "outlet" } }),
    );
  });
});

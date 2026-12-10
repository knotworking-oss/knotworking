import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FacilityChip, FacilityPicker, type FacilityOption } from "./facilities";

const facilities: FacilityOption[] = [
  { id: "fa", code: "LEEDS", name: "Leeds bakery", region: "North" },
  { id: "fb", code: "YORK", name: "York outlet" },
  { id: "fc", code: "OLD", name: "Old depot", status: "archived" },
];

describe("FacilityChip", () => {
  it("shows the code, named for screen readers", () => {
    render(<FacilityChip facilityId="fa" facilities={facilities} />);
    expect(screen.getByTitle("Leeds bakery").textContent).toBe("Leeds bakery, LEEDS");
  });

  it("shows nothing for a facility the viewer can't see, and Group only when asked", () => {
    const { container } = render(<FacilityChip facilityId="elsewhere" facilities={facilities} />);
    expect(container.textContent).toBe("");
    const group = render(<FacilityChip facilityId={null} facilities={facilities} />);
    expect(group.container.textContent).toBe("");
    render(<FacilityChip facilityId={null} facilities={facilities} showGroup />);
    expect(screen.getByText("Group")).toBeTruthy();
  });
});

describe("FacilityPicker", () => {
  it("appears only when there is more than one active facility to choose", () => {
    const onChange = vi.fn();
    const { container } = render(
      <FacilityPicker
        id="p"
        facilities={[facilities[0]!, facilities[2]!]}
        value={null}
        onChange={onChange}
      />,
    );
    expect(container.textContent).toBe("");
  });

  it("requires a facility for Required classes, leaving archived ones out", () => {
    const onChange = vi.fn();
    render(<FacilityPicker id="p" facilities={facilities} value={null} onChange={onChange} />);
    const select = screen.getByRole("combobox", { name: "Facility" }) as HTMLSelectElement;
    expect(select.required).toBe(true);
    expect([...select.options].map((o) => o.text)).toEqual([
      "Choose a facility",
      "Leeds bakery (LEEDS) · North",
      "York outlet (YORK)",
    ]);
    fireEvent.change(select, { target: { value: "fb" } });
    expect(onChange).toHaveBeenCalledWith("fb");
  });

  it("offers the group for Optional classes, in the workspace's own word", () => {
    const onChange = vi.fn();
    render(
      <FacilityPicker
        id="p"
        mode="optional"
        noun="outlet"
        facilities={facilities}
        value="fa"
        onChange={onChange}
      />,
    );
    const select = screen.getByRole("combobox", { name: "Outlet" }) as HTMLSelectElement;
    expect(select.options[0]!.text).toBe("Group (all outlets)");
    fireEvent.change(select, { target: { value: "" } });
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("keeps an archived facility listed while it is the current value", () => {
    render(<FacilityPicker id="p" facilities={facilities} value="fc" onChange={() => {}} />);
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("fc");
    expect([...select.options].some((o) => o.text === "Old depot (OLD) (archived)")).toBe(true);
  });
});

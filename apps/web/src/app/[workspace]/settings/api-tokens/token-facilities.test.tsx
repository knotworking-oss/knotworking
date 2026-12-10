import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { TokenFacilitiesField } from "./api-tokens-manager";

const state = vi.hoisted(() => ({
  facilities: [] as { id: string; code: string; name: string; status: string; cap: string }[],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/workspace-store", () => ({
  useWorkspace: () => ({ facilities: state.facilities, facilityNoun: null, can: () => true }),
}));
vi.mock("@/lib/auth-client", () => ({
  browserApi: () => ({}),
  unwrap: async (x: unknown) => x,
  unwrapEmpty: vi.fn(),
}));

const LEEDS = { id: "fa", code: "LEEDS", name: "Leeds", status: "active", cap: "full" };
const YORK = { id: "fb", code: "YORK", name: "York", status: "active", cap: "full" };

function Harness({ initial, onValue }: { initial: string[] | null; onValue: (v: string[] | null) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <TokenFacilitiesField
      idPrefix="t"
      value={value}
      onChange={(next) => {
        setValue(next);
        onValue(next);
      }}
    />
  );
}

describe("TokenFacilitiesField", () => {
  it("is hidden with one facility", () => {
    state.facilities = [LEEDS];
    const { container } = render(<Harness initial={null} onValue={() => {}} />);
    expect(container.textContent).toBe("");
  });

  it("narrows from every facility to the ticked ones, keeping other workspaces' facilities", () => {
    state.facilities = [LEEDS, YORK];
    const onValue = vi.fn();
    render(<Harness initial={null} onValue={onValue} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Every facility you can see" }));
    expect(onValue).toHaveBeenLastCalledWith(["fa", "fb"]);
    fireEvent.click(screen.getByRole("checkbox", { name: /York/ }));
    expect(onValue).toHaveBeenLastCalledWith(["fa"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Every facility you can see" }));
    expect(onValue).toHaveBeenLastCalledWith(null);
  });

  it("leaves a facility from another workspace on the list alone", () => {
    state.facilities = [LEEDS, YORK];
    const onValue = vi.fn();
    render(<Harness initial={["elsewhere", "fa"]} onValue={onValue} />);
    fireEvent.click(screen.getByRole("checkbox", { name: /York/ }));
    expect(onValue).toHaveBeenLastCalledWith(["elsewhere", "fa", "fb"]);
  });
});

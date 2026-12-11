import { describe, expect, it, vi } from "vitest";
import { forWorkspace } from "../events";

describe("forWorkspace (filtrage des événements)", () => {
  it("ne passe que les événements du workspace affiché", () => {
    let cur: string | null = "A";
    const h = vi.fn();
    const f = forWorkspace<{ workspaceId: string | null; n: number }>(() => cur, h);
    f({ payload: { workspaceId: "A", n: 1 } });
    f({ payload: { workspaceId: "B", n: 2 } }); // autre workspace
    f({ payload: { workspaceId: null, n: 3 } });
    cur = "B";
    f({ payload: { workspaceId: "A", n: 4 } }); // arrivé après la bascule : ignoré
    f({ payload: { workspaceId: "B", n: 5 } });
    cur = null;
    f({ payload: { workspaceId: "B", n: 6 } });
    expect(h.mock.calls.map((c) => c[0].n)).toEqual([1, 5]);
  });

  it("acceptNull laisse passer les avertissements globaux", () => {
    const h = vi.fn();
    const f = forWorkspace<{ workspaceId: string | null }>(() => "A", h, true);
    f({ payload: { workspaceId: null } });
    f({ payload: { workspaceId: "Z" } });
    expect(h).toHaveBeenCalledTimes(1);
  });
});
